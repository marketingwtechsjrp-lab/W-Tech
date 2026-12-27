import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const raiz = fileURLToPath(new URL('..', import.meta.url));
const { outputFiles } = await build({
  entryPoints: [`${raiz}server/vacuumRedirect.ts`],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'neutral',
  logLevel: 'silent',
});
const modulo = { exports: {} };
runInNewContext(outputFiles[0].text, { module: modulo, exports: modulo.exports, URLSearchParams });
const { vacuumPromoRedirect } = modulo.exports;

test('o link antigo vai para a página de preço cheio', () => {
  assert.equal(vacuumPromoRedirect('/maquina-de-vacuo', ''), '/vacuum-pump-standard');
  assert.equal(vacuumPromoRedirect('/maquina-de-vacuo/', ''), '/vacuum-pump-standard');
  assert.equal(vacuumPromoRedirect('/Maquina-de-Vacuo', ''), '/vacuum-pump-standard');
});

test('código do vendedor e dados de campanha seguem junto, sem alteração', () => {
  const query = '?ref=a1b2c3d4&utm_source=vendedor&fbclid=Iw%2BAR1&utm_campaign=m%C3%A1quina%20bf';
  assert.equal(vacuumPromoRedirect('/maquina-de-vacuo', query), `/vacuum-pump-standard${query}`);
});

test('condição privada e modo de teste continuam na página antiga', () => {
  assert.equal(vacuumPromoRedirect('/maquina-de-vacuo', '?condicao=abc'), null);
  assert.equal(vacuumPromoRedirect('/maquina-de-vacuo', '?utm_source=x&condicao=abc'), null);
  assert.equal(vacuumPromoRedirect('/maquina-de-vacuo', '?teste=abc'), null);
});

test('parâmetro privado vazio não segura a pessoa na página da promoção', () => {
  assert.equal(vacuumPromoRedirect('/maquina-de-vacuo', '?condicao='), '/vacuum-pump-standard?condicao=');
});

test('obrigado e as outras páginas não são desviadas', () => {
  for (const caminho of ['/maquina-de-vacuo/obrigado', '/vacuum-pump-standard', '/', '/maquina-de-vacuo-2']) {
    assert.equal(vacuumPromoRedirect(caminho, ''), null, caminho);
  }
});

test('a prévia do link não traz preço nem promoção escritos no código', () => {
  const config = readFileSync(`${raiz}vite.config.ts`, 'utf8');
  const trecho = config.slice(config.indexOf('const vacuumTitle'), config.indexOf('const assetsDir'));
  assert.ok(trecho.length > 0);
  assert.doesNotMatch(trecho, /R\$|Black Friday|pré-venda/i);
});
