import { WebSocketServer } from 'ws';
import url from 'url';
import userRepository from '../repositories/user.repository.js';
import PermissionManager from '../core/permissions/PermissionManager.js';
import { RESOURCES, ACTIONS } from '../config/constants.js';
import terminalService from '../modules/terminal/terminal.service.js';
import logger from '../config/logger.js';

const agentTerminalWss = new WebSocketServer({ noServer: true });

agentTerminalWss.on('connection', async (ws, request) => {
  const parsedUrl = url.parse(request.url, true);
  const { cols = 80, rows = 24, osUser = 'root', shell = 'bash', cwd } = parsedUrl.query;

  // Read API key from header first, fallback to query param for backwards compat
  const apiKey = request.headers['x-api-key'] || parsedUrl.query.apiKey;

  if (!apiKey || typeof apiKey !== 'string') {
    ws.close(4001, 'API key required');
    return;
  }

  // Auth + RBAC check: populate role and verify SYSTEM:EXECUTE permission
  let user;
  try {
    user = await userRepository.findByApiKey(apiKey);
  } catch (err) {
    logger.error(`Agent WS Terminal auth error: ${err.message}`);
    ws.close(4500, 'Authentication error');
    return;
  }

  if (!user || !user.isActive) {
    ws.close(4003, '');
    return;
  }

  if (user.mustChangePassword || !PermissionManager.userCan(user, RESOURCES.SYSTEM, ACTIONS.EXECUTE)) {
    logger.warn(`Agent WS Terminal: unauthorized access attempt by ${user.username || 'unknown'}`);
    ws.close(4003, 'Insufficient permissions');
    return;
  }

  // Validate shell — only allow known shells
  const safeShell = ['bash', 'zsh', 'fish', 'sh'].includes(shell) ? shell : 'bash';

  // Validate osUser — only allow safe username characters
  const safeOsUser = /^[a-zA-Z0-9_.-]{1,32}$/.test(osUser) ? osUser : 'root';

  // Validate cwd — reject control characters / null bytes
  const safeCwd = (typeof cwd === 'string' && cwd.length > 0 && !/[\r\n\0]/.test(cwd)) ? cwd : undefined;

  let sessionId;
  try {
    const result = terminalService.create(user._id || user.id, safeShell, parseInt(cols, 10), parseInt(rows, 10), safeOsUser, safeCwd);
    sessionId = result.sessionId;

    // Send created notification
    ws.send(JSON.stringify({ event: 'created', sessionId }));

    // Stream PTY data to client
    terminalService.onData(sessionId, (data) => {
      if (ws.readyState === 1) { // 1 = OPEN
        ws.send(data);
      }
    });

    // Handle PTY exit
    terminalService.onExit(sessionId, ({ exitCode }) => {
      if (ws.readyState === 1) { // 1 = OPEN
        ws.send(JSON.stringify({ event: 'exit', exitCode }));
        ws.close();
      }
    });

    ws.on('message', (message) => {
      try {
        const msgStr = message.toString();
        // Check if message is a JSON command
        if (msgStr.startsWith('{') && msgStr.endsWith('}')) {
          const parsed = JSON.parse(msgStr);
          if (parsed.action === 'resize') {
            terminalService.resize(sessionId, parseInt(parsed.cols, 10), parseInt(parsed.rows, 10));
            return;
          }
          if (parsed.action === 'kill') {
            terminalService.kill(sessionId);
            ws.close();
            return;
          }
        }
        // Write raw terminal input to PTY
        terminalService.write(sessionId, msgStr);
      } catch (err) {
        logger.error(`Agent WS Terminal message error: ${err.message}`);
      }
    });

    ws.on('close', () => {
      terminalService.kill(sessionId);
    });

    ws.on('error', (err) => {
      logger.error(`Agent WS Terminal socket error: ${err.message}`);
      terminalService.kill(sessionId);
    });

  } catch (err) {
    logger.error(`Agent WS Terminal setup failed: ${err.message}`);
    ws.close(4500, 'Terminal setup failed');
  }
});

export const handleAgentTerminalUpgrade = (request, socket, head) => {
  agentTerminalWss.handleUpgrade(request, socket, head, (ws) => {
    agentTerminalWss.emit('connection', ws, request);
  });
};
