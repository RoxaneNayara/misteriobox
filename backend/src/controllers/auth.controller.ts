import type { Request, Response } from 'express';
import { AppError } from '../errors/app-error';
import { requireSessionAuthTime, requireUserId } from '../middlewares/authenticate';
import { recordLoginOutcome } from '../security/rate-limit';
import { authService } from '../services/auth.service';
import { sendSuccess } from '../utils/http-response';

export const authController = {
  async register(request: Request, response: Response): Promise<void> {
    const session = await authService.register(request.body);
    sendSuccess(response, session, 201);
  },

  async login(request: Request, response: Response): Promise<void> {
    let session;
    try {
      session = await authService.login(request.body);
    } catch (error) {
      // Issue #41: credenciais incorretas contam como falha para o limitador (se ativo).
      if (error instanceof AppError && error.code === 'INVALID_CREDENTIALS') {
        await recordLoginOutcome(request, response, false);
      }
      throw error;
    }
    await recordLoginOutcome(request, response, true);
    sendSuccess(response, session);
  },

  async refresh(request: Request, response: Response): Promise<void> {
    const session = await authService.refresh(
      requireUserId(request),
      requireSessionAuthTime(request),
    );
    sendSuccess(response, session);
  },

  async me(request: Request, response: Response): Promise<void> {
    const user = await authService.getAuthenticatedUser(requireUserId(request));
    sendSuccess(response, user);
  },
};
