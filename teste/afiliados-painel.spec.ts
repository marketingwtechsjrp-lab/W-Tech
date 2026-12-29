import { expect, test, type Page } from '@playwright/test';

// A lista de afiliados só aparece para a equipe. Sessão e banco simulados:
//   VITE_SUPABASE_URL=http://127.0.0.1:54321 VITE_SUPABASE_ANON_KEY=teste npx playwright test teste/afiliados-painel.spec.ts
test.skip(!process.env.VITE_SUPABASE_URL || !process.env.VITE_SUPABASE_ANON_KEY, 'VITE_SUPABASE_URL/VITE_SUPABASE_ANON_KEY ausentes');

const AFILIADO = { name: 'Ana Teste', email: 'ana@exemplo.com', company: 'Ana ME', doc: '000', status: 'active' };

async function preparar(page: Page, resposta: { status: number; json: unknown }): Promise<string[]> {
  const pedidos: string[] = [];
  await page.route('**/api/staff/**', (route) => route.fulfill({ json: { success: true, roles: [], users: [], token: 'passe', expiresIn: 900 } }));
  await page.route('**/api/staff/me', (route) => route.fulfill({
    json: { success: true, user: { id: 'u1', name: 'Dono', email: 'dono@exemplo.com', role: 'Super Admin', permissions: { admin_access: true }, status: 'Active' } },
  }));
  await page.route('**/rest/v1/**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/get-kiwify-affiliates', (route) => {
    pedidos.push(route.request().url());
    return route.fulfill(resposta);
  });
  return pedidos;
}

test('a aba do painel mostra a lista que veio do servidor', async ({ page }) => {
  await preparar(page, { status: 200, json: { success: true, affiliates: [AFILIADO] } });
  await page.goto('/admin?view=affiliates_manager');
  await page.getByRole('button', { name: 'Gestão (1)' }).click();
  await expect(page.getByText(AFILIADO.email)).toBeVisible();
});

test('sem permissão ou com erro, a aba avisa em vez de parecer vazia', async ({ page }) => {
  await preparar(page, { status: 401, json: { success: false } });
  await page.goto('/admin?view=affiliates_manager');
  await page.getByRole('button', { name: /^Gestão$/ }).last().click();
  await expect(page.getByText('Não deu para carregar os afiliados', { exact: false })).toBeVisible();
});

test('a página pública /afiliados abre e nem pede a lista', async ({ page }) => {
  const pedidos = await preparar(page, { status: 200, json: { success: true, affiliates: [AFILIADO] } });
  await page.goto('/afiliados');
  await expect(page.getByRole('heading').first()).toBeVisible();
  await expect(page.getByText(AFILIADO.email)).toHaveCount(0);
  expect(pedidos).toEqual([]);
});
