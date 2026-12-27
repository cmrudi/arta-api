import { Request, Response } from 'express';

import { findRoamingPackages } from '../../services/roamingService';

/** Public: roaming packages an operator's number can buy, for the shop's /roaming page. */
export const getRoamingPackages = async (req: Request, res: Response): Promise<Response> => {
  try {
    const body = (req.body || {}) as { msisdn?: unknown; preview?: unknown };
    const result = await findRoamingPackages(
      String(req.params.operator || ''),
      typeof body.msisdn === 'string' ? body.msisdn : '',
      body.preview === true || body.preview === '1',
    );

    if (!result.success) {
      const status = result.reason === 'UNKNOWN_OPERATOR' ? 404 : result.reason === 'WRONG_OPERATOR' ? 422 : 400;
      return res.status(status).json(result);
    }

    return res.status(200).json(result);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: 'failed to load roaming packages',
      error: error instanceof Error ? error.message : 'unknown error',
    });
  }
};
