import { Router } from 'express';
import authController from './auth.controller.js';
import ssoController from './sso.controller.js';
import ldapController from './ldap.controller.js';
import passkeyController from './passkey.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { rbac } from '../../middleware/rbac.js';
import { RESOURCES, ACTIONS } from '../../config/constants.js';
import { authLimiter, twoFactorLimiter } from '../../middleware/rateLimiter.js';

const router = Router();

// ── Existing auth routes ──
router.post('/login', authLimiter, authController.login.bind(authController));
// [MED-4 FIX] Use dedicated 2FA rate limiter (5 attempts per 15 min) keyed by tempToken + IP
router.post('/2fa/verify', twoFactorLimiter, authController.verifyTwoFactor.bind(authController));
router.post('/refresh', authController.refresh.bind(authController));

// ── Public Passkey (FIDO2) Login ──
router.get('/passkey/auth-options', authLimiter, passkeyController.getAuthenticationOptions.bind(passkeyController));
router.post('/passkey/auth-verify', authLimiter, passkeyController.verifyAuthentication.bind(passkeyController));

// ── Public SSO & LDAP status / login endpoints ──
// Safe: only returns enabled/disabled status (no secrets)
router.get('/sso/config', ssoController.getConfig.bind(ssoController));
router.get('/ldap/config', ldapController.getConfig.bind(ldapController));
router.get('/sso/:provider/authorize', authLimiter, ssoController.authorize.bind(ssoController));
router.get('/sso/:provider/callback', authLimiter, ssoController.callback.bind(ssoController));
router.post('/ldap/login', authLimiter, ldapController.login.bind(ldapController));

// Protected routes
router.use(authenticate);
router.post('/logout', authController.logout.bind(authController));
router.post('/logout/all', authController.logoutAll.bind(authController));
router.delete('/sessions/:sessionId', authController.logoutSession.bind(authController));
router.get('/sessions', authController.getSessions.bind(authController));
router.get('/profile', authController.getProfile.bind(authController));
router.post('/2fa/setup', authController.setup2FA.bind(authController));
router.post('/2fa/enable', authController.enable2FA.bind(authController));
router.post('/2fa/disable', authController.disable2FA.bind(authController));

// ── Protected Passkey Management ──
router.get('/passkey/register-options', passkeyController.getRegistrationOptions.bind(passkeyController));
router.post('/passkey/register-verify', passkeyController.verifyRegistration.bind(passkeyController));
router.get('/passkey/list', passkeyController.listPasskeys.bind(passkeyController));
router.delete('/passkey/:id', passkeyController.deletePasskey.bind(passkeyController));

// ── SSO & LDAP Admin Config Routes (require SETTINGS:UPDATE) ──
router.post('/sso/config', rbac(RESOURCES.SETTINGS, ACTIONS.UPDATE), ssoController.saveConfig.bind(ssoController));
router.post('/ldap/config', rbac(RESOURCES.SETTINGS, ACTIONS.UPDATE), ldapController.saveConfig.bind(ldapController));
router.post('/ldap/test', rbac(RESOURCES.SETTINGS, ACTIONS.UPDATE), ldapController.testConnection.bind(ldapController));

export default router;

