import { expect, test, type Page } from '@playwright/test';

/**
 * Issue #41, etapa 3 — tratamento acessível do HTTP 429 no login e no cadastro (e R3: esperas acima
 * de 15 minutos).
 * As respostas 429 são simuladas com `page.route` (sem carga em nenhum backend) e o tempo é
 * controlado com `page.clock`.
 */
interface MockResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

const RATE_LIMITED = {
  error: {
    code: 'RATE_LIMITED',
    message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
  },
};
const INVALID = { error: { code: 'INVALID_CREDENTIALS', message: 'E-mail ou senha incorretos.' } };

async function mockAuth(page: Page, path: 'login' | 'register', responses: MockResponse[]) {
  const calls = { count: 0 };
  await page.route(`**/api/auth/${path}`, async (route) => {
    const response = responses[Math.min(calls.count, responses.length - 1)];
    calls.count += 1;
    await route.fulfill({
      status: response.status,
      contentType: 'application/json',
      headers: response.headers,
      body: JSON.stringify(response.body),
    });
  });
  return calls;
}

test.describe('HTTP 429 — login', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: new Date('2026-11-30T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-11-30T12:00:01Z'));
  });

  test('mensagem acessível, dados preservados, sem novos envios e liberação após Retry-After', async ({
    page,
  }) => {
    const calls = await mockAuth(page, 'login', [
      { status: 429, body: RATE_LIMITED, headers: { 'Retry-After': '30' } },
      { status: 401, body: INVALID },
    ]);
    await page.goto('/login');
    await page.getByTestId('login-email').fill('detetive@example.com');
    await page.getByTestId('login-password').fill('SenhaQualquer1');
    await page.getByTestId('login-submit').click();

    const notice = page.getByTestId('login-rate-limit');
    await expect(notice).toBeVisible();
    // Anunciada uma vez (role="alert"), com o tempo em palavras e sem detalhes internos.
    const announcement = notice.getByRole('alert');
    await expect(announcement).toHaveText(
      'Aguarde um pouco. Houve muitas tentativas em pouco tempo. Por segurança, tente novamente em 30 segundos.',
    );
    await expect(notice).not.toContainText(/conta|e-mail|IP|limite|detetive@example\.com/i);
    await expect(page.getByTestId('login-rate-limit-countdown')).toHaveAttribute(
      'aria-live',
      'off',
    );
    await expect(page.getByTestId('login-rate-limit-countdown')).toHaveText(
      'Tempo restante: 30 segundos.',
    );

    // Dados preservados; botão indisponível, mas focável e associado à mensagem.
    await expect(page.getByTestId('login-email')).toHaveValue('detetive@example.com');
    await expect(page.getByTestId('login-password')).toHaveValue('SenhaQualquer1');
    const submit = page.getByTestId('login-submit');
    await expect(submit).toHaveAttribute('aria-disabled', 'true');
    await expect(submit).toHaveAttribute('aria-describedby', 'login-rate-limit');
    await submit.focus();
    await expect(submit).toBeFocused();

    // Novas tentativas (clique e Enter) não são enviadas durante a espera. O Playwright trata
    // aria-disabled como desabilitado e esperaria; `force` simula a pessoa clicando mesmo assim.
    await submit.click({ force: true });
    await page.getByTestId('login-password').press('Enter');
    expect(calls.count).toBe(1);

    // A contagem avança; o anúncio inicial não é repetido a cada segundo.
    await page.clock.runFor(10_000);
    await expect(page.getByTestId('login-rate-limit-countdown')).toHaveText(
      'Tempo restante: 20 segundos.',
    );
    await expect(announcement).toContainText('30 segundos');

    // Fim da espera: anúncio educado e envio liberado.
    await page.clock.runFor(21_000);
    const ready = page.getByTestId('login-rate-limit-ready');
    await expect(ready).toHaveText('Você já pode tentar novamente.');
    await expect(ready).toHaveAttribute('role', 'status');
    await expect(submit).not.toHaveAttribute('aria-disabled');
    await expect(submit).not.toHaveAttribute('aria-describedby');

    // Próxima tentativa chega à API; os demais erros seguem como antes.
    await submit.click();
    await expect(page.getByTestId('login-error')).toHaveText('E-mail ou senha incorretos.');
    await expect(ready).toBeHidden();
    expect(calls.count).toBe(2);
  });

  test('erros que não são 429 continuam com a mensagem atual, sem aviso de espera', async ({
    page,
  }) => {
    await mockAuth(page, 'login', [{ status: 401, body: INVALID }]);
    await page.goto('/login');
    await page.getByTestId('login-email').fill('detetive@example.com');
    await page.getByTestId('login-password').fill('SenhaQualquer1');
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-error')).toHaveText('E-mail ou senha incorretos.');
    await expect(page.getByTestId('login-rate-limit')).toHaveCount(0);
    await expect(page.getByTestId('login-submit')).not.toHaveAttribute('aria-disabled');
  });
});

test.describe('HTTP 429 — cadastro', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: new Date('2026-11-30T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-11-30T12:00:01Z'));
  });

  test('sem Retry-After usa 1 minuto; formulário preservado e liberado ao final', async ({
    page,
  }) => {
    const calls = await mockAuth(page, 'register', [{ status: 429, body: RATE_LIMITED }]);
    await page.goto('/cadastro');
    await page.getByTestId('register-name').fill('Ana Souza');
    await page.getByTestId('register-email').fill('ana.souza@example.com');
    await page.getByTestId('register-password').fill('Detetive2026');
    await page.getByTestId('register-password-confirmation').fill('Detetive2026');
    await page.getByTestId('register-submit').click();

    const notice = page.getByTestId('register-rate-limit');
    await expect(notice.getByRole('alert')).toContainText('tente novamente em 1 minuto.');
    await expect(notice).not.toContainText(/ana\.souza|conta|cadastrad/i);
    await expect(page.getByTestId('register-error')).toHaveCount(0);
    await expect(page.getByTestId('register-name')).toHaveValue('Ana Souza');
    await expect(page.getByTestId('register-email')).toHaveValue('ana.souza@example.com');
    await expect(page.getByTestId('register-password')).toHaveValue('Detetive2026');
    await expect(page.getByTestId('register-password-confirmation')).toHaveValue('Detetive2026');

    await page.getByTestId('register-submit').click({ force: true });
    await page.getByTestId('register-password').press('Enter');
    expect(calls.count).toBe(1);

    await page.clock.runFor(61_000);
    await expect(page.getByTestId('register-rate-limit-ready')).toBeVisible();
    await expect(page.getByTestId('register-submit')).not.toHaveAttribute('aria-disabled');
  });

  test('o aviso não depende só de cor: título em texto e ícone decorativo oculto', async ({
    page,
  }) => {
    await mockAuth(page, 'register', [
      { status: 429, body: RATE_LIMITED, headers: { 'Retry-After': '125' } },
    ]);
    await page.goto('/cadastro');
    await page.getByTestId('register-name').fill('Ana Souza');
    await page.getByTestId('register-email').fill('ana.souza@example.com');
    await page.getByTestId('register-password').fill('Detetive2026');
    await page.getByTestId('register-password-confirmation').fill('Detetive2026');
    await page.getByTestId('register-submit').click();
    const notice = page.getByTestId('register-rate-limit');
    await expect(notice.locator('strong')).toHaveText('Aguarde um pouco.');
    await expect(notice.locator('.alert__icon')).toHaveAttribute('aria-hidden', 'true');
    await expect(notice.getByRole('alert')).toContainText('2 minutos e 5 segundos');
    await expect(notice.getByRole('alert')).toHaveCount(1);
  });
});

test.describe('HTTP 429 — espera acima de 15 minutos (R3)', () => {
  test.beforeEach(async ({ page }) => {
    await page.clock.install({ time: new Date('2026-11-30T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-11-30T12:00:01Z'));
  });

  test('cadastro com limite diário: não promete prazo nem anuncia liberação antecipada', async ({
    page,
  }) => {
    const calls = await mockAuth(page, 'register', [
      { status: 429, body: RATE_LIMITED, headers: { 'Retry-After': '86400' } },
    ]);
    await page.goto('/cadastro');
    await page.getByTestId('register-name').fill('Ana Souza');
    await page.getByTestId('register-email').fill('ana.souza@example.com');
    await page.getByTestId('register-password').fill('Detetive2026');
    await page.getByTestId('register-password-confirmation').fill('Detetive2026');
    await page.getByTestId('register-submit').click();

    const notice = page.getByTestId('register-rate-limit');
    await expect(notice.getByRole('alert')).toHaveText(
      'Aguarde um pouco. Houve muitas tentativas em pouco tempo. Por segurança, tente novamente mais tarde.',
    );
    await expect(page.getByTestId('register-rate-limit-countdown')).toHaveText(
      'Novo envio nesta tela em 15 minutos; a espera pode ser maior.',
    );
    await expect(page.getByTestId('register-submit')).toHaveAttribute('aria-disabled', 'true');
    await page.getByTestId('register-submit').click({ force: true });
    expect(calls.count).toBe(1);

    // Depois dos 15 minutos da tela: envio reativado, sem anunciar "já pode tentar".
    await page.clock.runFor(15 * 60_000 + 1_000);
    const later = page.getByTestId('register-rate-limit-later');
    await expect(later).toHaveAttribute('role', 'status');
    await expect(later).toContainText('a espera pode não ter terminado');
    await expect(page.getByTestId('register-rate-limit-ready')).toHaveCount(0);
    await expect(page.getByText('Você já pode tentar novamente.')).toHaveCount(0);
    await expect(page.getByTestId('register-submit')).not.toHaveAttribute('aria-disabled');

    // Se a API ainda recusar, o aviso volta, sem prazo.
    await page.getByTestId('register-submit').click();
    await expect(notice.getByRole('alert')).toContainText('tente novamente mais tarde.');
    await expect(later).toBeHidden();
    expect(calls.count).toBe(2);
  });

  test('login com Retry-After em data HTTP acima de 15 minutos tem o mesmo tratamento', async ({
    page,
  }) => {
    await mockAuth(page, 'login', [
      {
        status: 429,
        body: RATE_LIMITED,
        headers: { 'Retry-After': 'Mon, 30 Nov 2026 13:00:01 GMT' },
      },
    ]);
    await page.goto('/login');
    await page.getByTestId('login-email').fill('detetive@example.com');
    await page.getByTestId('login-password').fill('SenhaQualquer1');
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-rate-limit').getByRole('alert')).toContainText(
      'tente novamente mais tarde.',
    );
    await expect(page.getByTestId('login-rate-limit')).not.toContainText(/60 minutos|1 hora/);
    await page.clock.runFor(15 * 60_000 + 1_000);
    await expect(page.getByTestId('login-rate-limit-later')).toBeVisible();
    await expect(page.getByTestId('login-rate-limit-ready')).toHaveCount(0);
  });

  test('exatamente 15 minutos mantém o prazo e a liberação normais', async ({ page }) => {
    await mockAuth(page, 'login', [
      { status: 429, body: RATE_LIMITED, headers: { 'Retry-After': '900' } },
    ]);
    await page.goto('/login');
    await page.getByTestId('login-email').fill('detetive@example.com');
    await page.getByTestId('login-password').fill('SenhaQualquer1');
    await page.getByTestId('login-submit').click();
    await expect(page.getByTestId('login-rate-limit').getByRole('alert')).toContainText(
      'tente novamente em 15 minutos.',
    );
    await page.clock.runFor(15 * 60_000 + 1_000);
    await expect(page.getByTestId('login-rate-limit-ready')).toHaveText(
      'Você já pode tentar novamente.',
    );
  });
});
