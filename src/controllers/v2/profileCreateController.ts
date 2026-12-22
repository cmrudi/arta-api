import { timingSafeEqual } from 'crypto';

import { NextFunction, Request, Response } from 'express';

import { createProfileForLogin, ProfileError } from '../../services/customerProfileService';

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
 * Body { userId, auth0UserId, email?, emailVerified?, firstName?, lastName? }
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
