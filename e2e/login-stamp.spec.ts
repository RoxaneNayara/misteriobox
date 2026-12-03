import { expect, test, type Page } from '@playwright/test';

/**
 * Issue #52 (Fase 1) — carimbo "Acesso restrito" na tela de login.
 * Impressão única (stamp-press) que termina exatamente no estado de repouso do carimbo
 * (inclinação de 5°, opacidade 0,85), sem mover o layout nem atrapalhar o formulário.
 */

const STAMP = '[data-testid="login-stamp"]';

/** Matriz de rotate(5deg), como o navegador a devolve em getComputedStyle. */
const ROTATE_5 = [Math.cos(Math.PI / 36), Math.sin(Math.PI / 36)];

interface StampState {
  animationName: string;
  animationDuration: number;
  iterationCount: string;
  transform: number[];
  opacity: number;
  pointerEvents: string;
  runningAnimations: number;
}

async function readStamp(page: Page): Promise<StampState> {
  return page.locator(STAMP).evaluate((element) => {
    const style = getComputedStyle(element);
    const matrix = style.transform.match(/matrix\(([^)]+)\)/);
    return {
      animationName: style.animationName,
      animationDuration: parseFloat(style.animationDuration),
      iterationCount: style.animationIterationCount,
      transform: matrix ? matrix[1].split(',').map(Number) : [],
      opacity: Number(style.opacity),
      pointerEvents: style.pointerEvents,
      runningAnimations: element.getAnimations().filter((a) => a.playState !== 'finished').length,
    };
  });
}

/** Espera a impressão do carimbo e a transição de entrada da página terminarem. */
async function waitForEntryAnimations(page: Page): Promise<void> {
  await page.locator(STAMP).evaluate(async (element) => {
    const transition = element.closest('.page-transition');
    const animations = [
      ...element.getAnimations(),
      ...(transition ? transition.getAnimations() : []),
    ];
    await Promise.all(animations.map((animation) => animation.finished));
  });
}

/** Caixa do elemento relativa ao cartão (independe da transição de entrada da página). */
async function boxRelativeToCard(page: Page, selector: string) {
  return page.locator(selector).evaluate((element) => {
    const card = element.closest('.auth-card')!.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return {
      left: box.left - card.left,
      top: box.top - card.top,
      width: box.width,
      height: box.height,
    };
  });
}

type Box = Awaited<ReturnType<typeof boxRelativeToCard>>;

/** Mesma caixa, com tolerância subpixel (a transição de entrada ainda pode estar em curso). */
function expectSameBox(actual: Box, expected: Box): void {
  for (const key of ['left', 'top', 'width', 'height'] as const) {
    expect(Math.abs(actual[key] - expected[key])).toBeLessThan(0.5);
  }
}

function expectRestingStamp(state: StampState): void {
  expect(state.opacity).toBeCloseTo(0.85, 2);
  expect(state.transform).toHaveLength(6);
  const [a, b, c, d, tx, ty] = state.transform;
  expect(a).toBeCloseTo(ROTATE_5[0], 3);
  expect(b).toBeCloseTo(ROTATE_5[1], 3);
  expect(c).toBeCloseTo(-ROTATE_5[1], 3);
  expect(d).toBeCloseTo(ROTATE_5[0], 3);
  expect(tx).toBeCloseTo(0, 3);
  expect(ty).toBeCloseTo(0, 3);
}

test.describe('Carimbo "Acesso restrito" do login (Issue #52)', () => {
  test('imprime uma única vez, de 500 a 900 ms, e assenta na inclinação e opacidade originais', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/login');
    const stamp = page.locator(STAMP);
    await expect(stamp).toHaveText(/acesso restrito/i);
    await expect(stamp).toHaveAttribute('aria-hidden', 'true');

    const during = await readStamp(page);
    expect(during.animationName).toBe('stamp-press');
    expect(during.iterationCount).toBe('1');
    expect(during.animationDuration).toBeGreaterThanOrEqual(0.5);
    expect(during.animationDuration).toBeLessThanOrEqual(0.9);

    await waitForEntryAnimations(page);
    const after = await readStamp(page);
    expect(after.runningAnimations).toBe(0);
    expectRestingStamp(after);
    await expect(stamp).toHaveCSS('top', '17.6px');
    await expect(stamp).toHaveCSS('right', '17.6px');
  });

  test('a posição final é a mesma do carimbo sem animação', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/login');
    await waitForEntryAnimations(page);
    const animated = await boxRelativeToCard(page, STAMP);

    await page.locator(STAMP).evaluate((element) => {
      (element as HTMLElement).style.animation = 'none';
    });
    const resting = await boxRelativeToCard(page, STAMP);

    expectSameBox(animated, resting);
  });

  for (const width of [1280, 360]) {
    test(`em ${width}px, fica dentro do cartão e longe do título em todos os quadros`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      await page.goto('/login');
      await expect(page.locator(STAMP)).toBeVisible();

      // Percorre a animação a cada 5 ms e calcula os 4 cantos do carimbo já transformado.
      const result = await page.locator(STAMP).evaluate((element) => {
        const stamp = element as HTMLElement;
        const card = stamp.closest('.auth-card') as HTMLElement;
        const cardRect = card.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(document.getElementById('login-title')!);
        const titleLines = [...range.getClientRects()].map((r) => ({
          left: r.left - cardRect.left,
          right: r.right - cardRect.left,
          top: r.top - cardRect.top,
          bottom: r.bottom - cardRect.top,
        }));
        const [animation] = stamp.getAnimations();
        animation.pause();
        const delay = Number(animation.effect!.getTiming().delay);
        const duration = Number(animation.effect!.getComputedTiming().duration);
        const failures: string[] = [];
        for (let t = 0; t <= duration; t += 5) {
          animation.currentTime = delay + t;
          const matrix = new DOMMatrix(getComputedStyle(stamp).transform);
          const w = stamp.offsetWidth;
          const h = stamp.offsetHeight;
          const cx = stamp.offsetLeft + w / 2;
          const cy = stamp.offsetTop + h / 2;
          const corners = [
            [-w / 2, -h / 2],
            [w / 2, -h / 2],
            [w / 2, h / 2],
            [-w / 2, h / 2],
          ].map(([x, y]) => matrix.transformPoint(new DOMPoint(x, y)));
          const left = cx + Math.min(...corners.map((p) => p.x));
          const right = cx + Math.max(...corners.map((p) => p.x));
          const top = cy + Math.min(...corners.map((p) => p.y));
          const bottom = cy + Math.max(...corners.map((p) => p.y));
          if (left < 0 || top < 0 || right > card.offsetWidth || bottom > card.offsetHeight) {
            failures.push(`${t} ms: fora do cartão`);
          }
          const overTitle = titleLines.some(
            (line) =>
              left < line.right && right > line.left && top < line.bottom && bottom > line.top,
          );
          if (overTitle) failures.push(`${t} ms: sobre o título`);
        }
        animation.finish();
        return failures;
      });

      expect(result).toEqual([]);
    });
  }

  test('com redução de movimento, o carimbo já aparece estático', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/login');
    await expect(page.locator(STAMP)).toBeVisible();

    const state = await readStamp(page);
    expect(state.animationName).toBe('none');
    expect(state.runningAnimations).toBe(0);
    expectRestingStamp(state);
  });

  test('não interfere no formulário: sem cliques, sem deslocamento de layout e sem perda de foco', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.addInitScript(() => {
      const shifts: number[] = [];
      (window as unknown as { __layoutShifts: number[] }).__layoutShifts = shifts;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          shifts.push((entry as unknown as { value: number }).value);
        }
      }).observe({ type: 'layout-shift', buffered: true });
    });
    await page.goto('/login');

    const state = await readStamp(page);
    expect(state.pointerEvents).toBe('none');
    const formBefore = await boxRelativeToCard(page, '[data-testid="login-form"]');
    const titleBefore = await boxRelativeToCard(page, '#login-title');

    // Digita enquanto o carimbo ainda está sendo impresso: o foco permanece no campo.
    const email = page.getByTestId('login-email');
    await email.click();
    await page.keyboard.type('detetive@example.com');
    await expect(email).toBeFocused();
    await expect(email).toHaveValue('detetive@example.com');

    await waitForEntryAnimations(page);
    await expect(email).toBeFocused();

    // Clicar no ponto do carimbo atinge o que está por baixo, nunca o próprio carimbo.
    const hit = await page.locator(STAMP).evaluate((element) => {
      const box = element.getBoundingClientRect();
      const target = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return target === element || element.contains(target);
    });
    expect(hit).toBe(false);

    expectSameBox(await boxRelativeToCard(page, '[data-testid="login-form"]'), formBefore);
    expectSameBox(await boxRelativeToCard(page, '#login-title'), titleBefore);
    const cls = await page.evaluate(() =>
      (window as unknown as { __layoutShifts: number[] }).__layoutShifts.reduce((a, b) => a + b, 0),
    );
    expect(cls).toBeLessThan(0.01);
  });

  test('o carimbo "Novo recruta" do cadastro continua sem animação nesta fase', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/cadastro');
    const stamp = page.locator('.dossier__stamp');
    await expect(stamp).toHaveText(/novo recruta/i);
    await expect(stamp).toHaveCSS('animation-name', 'none');
    await expect(stamp).toHaveCSS('pointer-events', 'auto');
  });
});
