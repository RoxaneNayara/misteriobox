import { expect, test, type Locator, type Page } from '@playwright/test';
import { createPlayer, restoreSession } from './support/api';

/**
 * Issue #52 (Fase 2) — microinterações dos botões e dos cartões do catálogo, com o anel de foco
 * do teclado visível em todas as variantes de botão (inclusive o primário "Entrar").
 */

/** Anel externo de --focus-ring (2px dourado, de 3 a 5px fora do botão). */
const FOCUS_RING = 'rgb(230, 200, 115) 0px 0px 0px 5px';
/** Brilho dourado do hover do botão primário. */
const PRIMARY_HOVER_GLOW = 'rgba(201, 165, 74, 0.38) 0px 8px 26px 0px';
/** --color-gold-deep: borda do cartão destacado. */
const CARD_HIGHLIGHT_BORDER = 'rgb(138, 109, 42)';
const NO_TRANSFORM = 'none';
const HOVER_LIFT = 'matrix(1, 0, 0, 1, 0, -1)';
const PRESSED = 'matrix(0.98, 0, 0, 0.98, 0, 1)';
const CARD_LIFT = 'matrix(1, 0, 0, 1, 0, -4)';

const css = (locator: Locator, property: string) =>
  locator.evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);

/** Espera as transições curtas terminarem e devolve o estado visual do elemento. */
async function settled(locator: Locator) {
  // Transições canceladas (por exemplo, quando o foco muda) rejeitam `finished`: espera até não
  // restar nenhuma em andamento.
  await locator.evaluate(async (element) => {
    for (let round = 0; round < 10 && element.getAnimations().length > 0; round += 1) {
      await Promise.all(
        element.getAnimations().map((animation) => animation.finished.catch(() => undefined)),
      );
    }
  });
  return locator.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      boxShadow: style.boxShadow,
      transform: style.transform,
      filter: style.filter,
      borderColor: style.borderTopColor,
      focusVisible: element.matches(':focus-visible'),
    };
  });
}

async function openCatalog(page: Page, request: Parameters<typeof createPlayer>[0]) {
  const player = await createPlayer(request);
  await restoreSession(page, player);
  await page.goto('/');
  await expect(page.getByTestId('mission-action-missao-001')).toBeVisible();
  // Espera a entrada escalonada dos cartões, para medir só as microinterações.
  await page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll('.mission-card')].flatMap((card) =>
        card.getAnimations().map((animation) => animation.finished),
      ),
    ),
  );
}

async function noHorizontalScroll(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ),
  ).toBe(0);
}

test.describe('Anel de foco do teclado (CA02)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('o primário "Entrar" mostra o anel com Tab e Shift+Tab, inclusive sob o mouse', async ({
    page,
  }) => {
    await page.goto('/login');
    const submit = page.getByTestId('login-submit');
    await page.getByTestId('login-password').focus();

    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    expect((await settled(submit)).boxShadow).toContain(FOCUS_RING);

    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('login-password')).toBeFocused();
    expect((await settled(submit)).boxShadow).not.toContain(FOCUS_RING);

    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    expect((await settled(submit)).boxShadow).toContain(FOCUS_RING);

    // Antes, o hover do primário substituía o box-shadow e o anel sumia.
    await submit.hover();
    const hovered = await settled(submit);
    expect(hovered.boxShadow).toContain(FOCUS_RING);
    expect(hovered.boxShadow).toContain(PRIMARY_HOVER_GLOW);
  });

  test('as variantes ghost e secundária do cabeçalho também mostram o anel', async ({ page }) => {
    await page.goto('/login');
    await page.getByTestId('brand-link').focus();
    for (const id of ['nav-login', 'nav-register']) {
      await page.keyboard.press('Tab');
      const button = page.getByTestId(id);
      await expect(button).toBeFocused();
      const state = await settled(button);
      expect(state.focusVisible).toBe(true);
      expect(state.boxShadow).toContain(FOCUS_RING);
    }
  });

  test('no catálogo, ação do caso e "Sair" mostram o anel', async ({ page, request }) => {
    await openCatalog(page, request);
    const card = page.getByTestId('mission-card-missao-001');
    await card.getByRole('button', { name: 'Ler sinopse completa' }).focus();
    await page.keyboard.press('Tab');
    const action = page.getByTestId('mission-action-missao-001');
    await expect(action).toBeFocused();
    expect((await settled(action)).boxShadow).toContain(FOCUS_RING);

    await page.getByTestId('nav-history').focus();
    await page.keyboard.press('Tab');
    const logout = page.getByTestId('logout-button');
    await expect(logout).toBeFocused();
    expect((await settled(logout)).boxShadow).toContain(FOCUS_RING);
  });

  test('um clique com o mouse não mostra o anel (só o teclado)', async ({ page }) => {
    await page.goto('/login');
    const submit = page.getByTestId('login-submit');
    await submit.click(); // formulário vazio: só validação local, permanece na tela
    await expect(page.getByTestId('login-form')).toBeVisible();
    const state = await settled(submit);
    expect(state.focusVisible).toBe(false);
    expect(state.boxShadow).not.toContain(FOCUS_RING);
  });
});

test.describe('Hover e clique (CA01) e cartões (CA03)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });

  test('o primário tem brilho dourado e leve elevação no hover, e afunda ao pressionar', async ({
    page,
  }) => {
    await page.goto('/login');
    const submit = page.getByTestId('login-submit');
    const resting = await settled(submit);
    expect(resting.transform).toBe(NO_TRANSFORM);
    expect(resting.boxShadow).not.toContain(PRIMARY_HOVER_GLOW);

    await submit.hover();
    const hovered = await settled(submit);
    expect(hovered.boxShadow).toContain(PRIMARY_HOVER_GLOW);
    expect(hovered.transform).toBe(HOVER_LIFT);

    await page.mouse.down();
    const pressed = await settled(submit);
    expect(pressed.transform).toBe(PRESSED);
    expect(pressed.filter).toBe('brightness(0.92)');
    // Solta fora do botão: nenhum envio acontece.
    await page.mouse.move(5, 5);
    await page.mouse.up();
    expect((await settled(submit)).transform).toBe(NO_TRANSFORM);
  });

  test('as variantes ghost e secundária ganham borda dourada no hover', async ({ page }) => {
    await page.goto('/login');
    for (const id of ['nav-login', 'nav-register']) {
      const button = page.getByTestId(id);
      const resting = await settled(button);
      await button.hover();
      const hovered = await settled(button);
      expect(hovered.borderColor).toBe('rgb(201, 165, 74)');
      expect(hovered.borderColor).not.toBe(resting.borderColor);
      expect(hovered.transform).toBe(HOVER_LIFT);
      await page.mouse.move(5, 790);
    }
  });

  test('o cartão tem o mesmo destaque no hover e no foco por teclado', async ({
    page,
    request,
  }) => {
    await openCatalog(page, request);
    const card = page.getByTestId('mission-card-missao-001');
    const resting = await settled(card);
    expect(resting.transform).toBe(NO_TRANSFORM);
    expect(resting.borderColor).not.toBe(CARD_HIGHLIGHT_BORDER);

    await card.hover({ position: { x: 40, y: 40 } });
    const hovered = await settled(card);
    expect(hovered.transform).toBe(CARD_LIFT);
    expect(hovered.borderColor).toBe(CARD_HIGHLIGHT_BORDER);

    await page.mouse.move(5, 5);
    expect((await settled(card)).transform).toBe(NO_TRANSFORM);

    await card.getByRole('button', { name: 'Ler sinopse completa' }).focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('mission-action-missao-001')).toBeFocused();
    const focused = await settled(card);
    expect(focused.transform).toBe(hovered.transform);
    expect(focused.borderColor).toBe(hovered.borderColor);
    expect(focused.boxShadow).toBe(hovered.boxShadow);

    // Sair do cartão pelo teclado remove o destaque.
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(card.locator(':focus')).toHaveCount(0);
    expect((await settled(card)).transform).toBe(NO_TRANSFORM);
  });
});

test.describe('Estados desabilitados (CA05)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });

  test('carregando ("Entrando..."): sem hover nem resposta ao pressionar', async ({ page }) => {
    let release: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => (release = resolve));
    await page.route('**/api/auth/login', async (route) => {
      await pending;
      await route.abort();
    });
    await page.goto('/login');
    await page.getByTestId('login-email').fill('detetive@example.com');
    await page.getByTestId('login-password').fill('SenhaQualquer1');
    const submit = page.getByTestId('login-submit');
    await submit.click();
    await expect(submit).toBeDisabled();
    await expect(submit).toHaveText('Entrando...');

    await submit.hover({ force: true });
    await page.mouse.down();
    const state = await settled(submit);
    expect(state.boxShadow).not.toContain(PRIMARY_HOVER_GLOW);
    expect(state.transform).toBe(NO_TRANSFORM);
    expect(state.filter).toBe('none');
    await page.mouse.up();
    release();
  });

  test('aria-disabled (espera após 429): sem hover nem clique ativo, mas com anel de foco', async ({
    page,
  }) => {
    await page.route('**/api/auth/login', (route) =>
      route.fulfill({
        status: 429,
        contentType: 'application/json',
        headers: { 'Retry-After': '120' },
        body: JSON.stringify({
          error: {
            code: 'RATE_LIMITED',
            message: 'Muitas tentativas. Aguarde alguns minutos e tente novamente.',
          },
        }),
      }),
    );
    await page.goto('/login');
    await page.getByTestId('login-email').fill('detetive@example.com');
    await page.getByTestId('login-password').fill('SenhaQualquer1');
    const submit = page.getByTestId('login-submit');
    await submit.click();
    await expect(submit).toHaveAttribute('aria-disabled', 'true');

    await page.mouse.move(5, 5);
    await submit.hover();
    await page.mouse.down();
    const state = await settled(submit);
    expect(state.boxShadow).not.toContain(PRIMARY_HOVER_GLOW);
    expect(state.transform).toBe(NO_TRANSFORM);
    expect(state.filter).toBe('none');
    await page.mouse.move(5, 5);
    await page.mouse.up();

    // Continua alcançável pelo teclado, com foco visível.
    await page.getByTestId('login-password').focus();
    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    expect((await settled(submit)).boxShadow).toContain(FOCUS_RING);
  });
});

test.describe('Movimento reduzido (CA06)', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
  });

  test('botões: mantém cor e brilho, sem elevação nem escala', async ({ page }) => {
    await page.goto('/login');
    const submit = page.getByTestId('login-submit');
    await submit.hover();
    const hovered = await settled(submit);
    expect(hovered.boxShadow).toContain(PRIMARY_HOVER_GLOW);
    expect(hovered.transform).toBe(NO_TRANSFORM);

    await page.mouse.down();
    const pressed = await settled(submit);
    expect(pressed.filter).toBe('brightness(0.92)');
    expect(pressed.transform).toBe(NO_TRANSFORM);
    await page.mouse.move(5, 5);
    await page.mouse.up();
  });

  test('cartões: destaque de borda sem elevação nem zoom da capa', async ({ page, request }) => {
    await openCatalog(page, request);
    const card = page.getByTestId('mission-card-missao-001');
    const cover = card.locator('.cover');

    await card.hover({ position: { x: 40, y: 40 } });
    const hovered = await settled(card);
    expect(hovered.borderColor).toBe(CARD_HIGHLIGHT_BORDER);
    expect(hovered.transform).toBe(NO_TRANSFORM);
    expect(await css(cover, 'transform')).toBe(NO_TRANSFORM);

    await page.mouse.move(5, 5);
    await card.getByRole('button', { name: 'Ler sinopse completa' }).focus();
    await page.keyboard.press('Tab');
    const focused = await settled(card);
    expect(focused.borderColor).toBe(CARD_HIGHLIGHT_BORDER);
    expect(focused.transform).toBe(NO_TRANSFORM);
    expect(await css(cover, 'transform')).toBe(NO_TRANSFORM);
  });
});

test.describe('Toque, sem hover (CA04), em 360px', () => {
  test.use({
    viewport: { width: 360, height: 800 },
    hasTouch: true,
    isMobile: true,
  });

  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
  });

  test('o dispositivo emulado não tem hover e usa ponteiro grosso', async ({ page }) => {
    await page.goto('/login');
    expect(
      await page.evaluate(() => ({
        hoverNone: matchMedia('(hover: none)').matches,
        pointerCoarse: matchMedia('(pointer: coarse)').matches,
      })),
    ).toEqual({ hoverNone: true, pointerCoarse: true });
  });

  test('tocar no primário não deixa brilho, elevação nem anel presos', async ({ page }) => {
    await page.goto('/login');
    const submit = page.getByTestId('login-submit');
    await submit.tap(); // formulário vazio: só validação local
    await expect(page.getByTestId('login-form')).toBeVisible();
    const state = await settled(submit);
    expect(state.boxShadow).not.toContain(PRIMARY_HOVER_GLOW);
    expect(state.boxShadow).not.toContain(FOCUS_RING);
    expect(state.transform).toBe(NO_TRANSFORM);
    expect(state.filter).toBe('none');
    await noHorizontalScroll(page);
  });

  test('tocar em um cartão não o deixa destacado', async ({ page, request }) => {
    await openCatalog(page, request);
    const card = page.getByTestId('mission-card-missao-001');
    const toggle = card.getByRole('button', { name: 'Ler sinopse completa' });
    await toggle.tap();
    await expect(card.getByRole('button', { name: 'Mostrar menos' })).toBeVisible();
    const state = await settled(card);
    expect(state.transform).toBe(NO_TRANSFORM);
    expect(state.borderColor).not.toBe(CARD_HIGHLIGHT_BORDER);
    await noHorizontalScroll(page);
  });
});
