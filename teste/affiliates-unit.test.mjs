import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iniciarHarness } from './_apiHarness.mjs';

// A lista de afiliados (nome, e-mail, CPF/CNPJ) já ficou aberta no código do site e nesta rota.

const SALVO = { name: 'Ana Teste', email: 'ana@exemplo.com', company: 'Ana ME', doc: '00000000000', status: 'active' };
const RAIZ = fileURLToPath(new URL('..', import.meta.url));

let h;
let handler;
const cookie = 'wtech_staff_session=token-de-teste';

const entrarCom = (permissions) => {
  h.estado.rpcs.site_staff_session_validar = () => [{ id: '1', name: 'Equipe', email: 'e@exemplo.com', role_id: null, permissions, status: 'Active' }];
};

before(async () => {
  h = await iniciarHarness("export { default, mergeAffiliates } from './server/edge/get-kiwify-affiliates.ts';");
  handler = h.modulo.default;
});

after(() => h.fechar());

beforeEach(() => {
  h.estado.rpcs = {};
  h.estado.recusar = new Set();
  h.estado.chamadas.length = 0;
  h.estado.tabelas = { SITE_Affiliates: [SALVO], SITE_Config: [] };
});

const pedir = (opcoes = {}) => h.chamar(handler, null, { metodo: 'GET', ...opcoes });

test('sem login não devolve afiliado nem consulta a lista', async () => {
  const r = await pedir();
  assert.equal(r.codigo, 401);
  assert.equal(JSON.stringify(r.corpo).includes('@'), false);
  assert.equal(h.chamadasDe('SITE_Affiliates').length, 0);
});

test('equipe sem a permissão de marketing é recusada', async () => {
  entrarCom({ orders_view: true });
  const r = await pedir({ cookie });
  assert.equal(r.codigo, 403);
  assert.equal(h.chamadasDe('SITE_Affiliates').length, 0);
});

test('equipe de marketing recebe a lista do banco, sem guardar em cache', async () => {
  entrarCom({ marketing_view: true });
  const r = await pedir({ cookie });
  assert.equal(r.codigo, 200);
  assert.deepEqual(r.corpo.affiliates, [SALVO]);
  assert.match(r.cabecalhos['cache-control'], /no-store/);
});

test('falha na Kiwify não esconde a lista salva', async () => {
  entrarCom({ marketing_view: true });
  h.estado.recusar = new Set(['SITE_Config']);
  const r = await pedir({ cookie });
  assert.equal(r.codigo, 200);
  assert.deepEqual(r.corpo.affiliates, [SALVO]);
});

test('falha ao ler o banco vira erro, e não lista vazia', async () => {
  entrarCom({ marketing_view: true });
  h.estado.recusar = new Set(['SITE_Affiliates']);
  const r = await pedir({ cookie });
  assert.equal(r.codigo, 500);
  assert.equal(r.corpo.success, false);
});

test('afiliado novo da Kiwify entra na lista, sem repetir quem já está salvo', () => {
  const lista = h.modulo.mergeAffiliates([SALVO], [
    { name: 'Outra', email: 'ANA@exemplo.com', status: 'active' },
    { name: null, email: 'bia@exemplo.com', company_name: 'Bia Ltda', company_cnpj: '11', director_cpf: '22', status: 'active' },
  ]);
  assert.deepEqual(lista, [SALVO, { name: '', email: 'bia@exemplo.com', company: 'Bia Ltda', doc: '11', status: 'active' }]);
});

test('nenhum arquivo que vai para o navegador traz uma lista de e-mails', () => {
  const arquivos = ['components', 'pages', 'lib', 'hooks', 'context'].flatMap((pasta) =>
    readdirSync(path.join(RAIZ, pasta), { recursive: true }).map((nome) => path.join(RAIZ, pasta, nome)),
  ).filter((arquivo) => /\.(tsx?|json)$/.test(arquivo) && statSync(arquivo).isFile());
  const comLista = arquivos.filter((arquivo) => new Set(readFileSync(arquivo, 'utf8').match(/[\w.+-]+@[\w-]+\.[a-z]{2,}/gi)).size > 20);
  assert.deepEqual(comLista, []);
});
