import { timingSafeEqual } from 'crypto';

import { NextFunction, Request, Response } from 'express';

import { isTwilioWhatsappConfigured, sendWhatsappTemplate } from '../../lib/twilioWhatsapp';
import { createProfileForLogin, normalizeWhatsapp, ProfileError } from '../../services/customerProfileService';

// POST /v2/profile/create: called only by the Auth0 post-login Action (tenant
// artamobile.us.auth0.com) on a user's first login, server to server. Authorized by
// a shared secret in the x-arta-action-secret header: env AUTH0_ACTION_SECRET here,
// Action secret ARTA_ACTION_SECRET in Auth0.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const sameSecret = (given: string, expected: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);

  return a.length === b.length && timingSafeEqual(a, b);
};

export const requireAuth0ActionSecret = (req: Request, res: Response, next: NextFunction): Response | void => {
  const expected = process.env.AUTH0_ACTION_SECRET;

  if (!expected) return res.status(503).json({ success: false, message: 'action secret is not configured' });

  const given = req.header('x-arta-action-secret');

  if (typeof given !== 'string' || !sameSecret(given, expected)) {
    return res.status(401).json({ success: false, message: 'unauthorized' });
  }

  return next();
};

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * Body { userId, auth0UserId, email?, emailVerified?, phone?, phoneVerified?, firstName?, lastName? }
 * -> { success, userId, created }. userId is the Action's candidate id; the
 * returned userId is the one to save in app_metadata.arta_user_id.
 */
export const postProfileCreate = async (req: Request, res: Response): Promise<Response> => {
  const body = (req.body || {}) as Record<string, unknown>;
  const candidateUserId = text(body.userId)?.toLowerCase();
  const auth0UserId = text(body.auth0UserId);
  const rawEmail = text(body.email);

  if (!candidateUserId || !UUID.test(candidateUserId) || !auth0UserId) {
    return res.status(400).json({ success: false, message: 'userId (uuid) and auth0UserId are required' });
  }
  if (rawEmail && !rawEmail.includes('@')) {
    return res.status(400).json({ success: false, message: 'email is not valid' });
  }

  try {
    const result = await createProfileForLogin({
      candidateUserId,
      auth0UserId,
      // Only a verified email is attached to a profile (it decides which eSIMs are theirs).
      email: rawEmail && body.emailVerified === true ? rawEmail : undefined,
      // Likewise a phone number only once Auth0 verified it (a WhatsApp login code).
      phone: text(body.phone) && body.phoneVerified === true ? text(body.phone) : undefined,
      firstName: text(body.firstName),
      lastName: text(body.lastName),
    });

    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    if (error instanceof ProfileError) {
      return res.status(error.status).json({ success: false, reason: error.reason, message: error.message });
    }
    console.error('profile create failed', error);

    return res.status(500).json({ success: false, message: 'profile could not be created' });
  }
};

// POST /v2/auth/whatsapp-code: called only by the Auth0 custom phone provider Action,
// which hands us the login code Auth0 generated for a passwordless phone login. We
// deliver it with the Meta-approved WhatsApp authentication template (variable {{1}}).
// Body { to (E.164), code, locale? }.
// Indonesian numbers get the Indonesian template, other countries the English one
// (Auth0's login locale is always "en" here, so it can't tell us the language).
const loginTemplate = (to?: string): string => {
  const en = (process.env.TWILIO_TEMPLATE_WHATSAPP_OTP_EN || '').trim();
  const id = (process.env.TWILIO_TEMPLATE_WHATSAPP_OTP || '').trim();

  return (to && !to.startsWith('+62') && en) || id;
};

const masked = (e164: string): string => `${e164.slice(0, 5)}…${e164.slice(-3)}`;

export const postWhatsappLoginCode = async (req: Request, res: Response): Promise<Response> => {
  const body = (req.body || {}) as Record<string, unknown>;
  const to = normalizeWhatsapp(body.to);
  const code = text(body.code);

  if (!to || !code || !/^\d{4,8}$/.test(code)) {
    return res.status(400).json({ success: false, message: 'to (E.164) and a numeric code are required' });
  }
  if (!isTwilioWhatsappConfigured() || !loginTemplate()) {
    return res.status(503).json({ success: false, message: 'WhatsApp sending is not configured' });
  }

  try {
    const sent = await sendWhatsappTemplate(to, loginTemplate(to), { 1: code });

    if (!sent.ok) {
      console.error('WhatsApp login code not sent', masked(to), sent.httpStatus, sent.code, sent.message);

      return res.status(502).json({ success: false, reason: String(sent.code || sent.httpStatus), message: 'not sent' });
    }
    console.log('WhatsApp login code sent', masked(to), sent.sid);

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error('WhatsApp login code failed', masked(to), error);

    return res.status(502).json({ success: false, message: 'not sent' });
  }
};
