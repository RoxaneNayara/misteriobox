import { Router } from 'express';
import { authController } from '../controllers/auth.controller';
import { authenticate } from '../middlewares/authenticate';
import { validateBody } from '../middlewares/validate';
import {
  loginAccountGuard,
  loginRequestGuard,
  registerEmailGuard,
  registerRequestGuard,
} from '../security/rate-limit';
import { loginSchema, registerSchema } from '../validators/auth.validator';

export const authRoutes = Router();

// Issue #41: os limites por IP rodam antes da validação e do bcrypt; os limites por conta/e-mail,
// depois da validação (e-mail normalizado). Com RATE_LIMIT_MODE=off, os guardas não fazem nada.
authRoutes.post(
  '/register',
  registerRequestGuard,
  validateBody(registerSchema),
  registerEmailGuard,
  authController.register,
);
authRoutes.post(
  '/login',
  loginRequestGuard,
  validateBody(loginSchema),
  loginAccountGuard,
  authController.login,
);
authRoutes.get('/me', authenticate, authController.me);
authRoutes.post('/refresh', authenticate, authController.refresh);
