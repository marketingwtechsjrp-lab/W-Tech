import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// As tarefas diárias ficaram meses sendo recusadas porque o script mandava a chave vazia.
// Aqui o script de verdade roda contra um site e um docker de mentira.

const SCRIPT = fileURLToPath(new URL('../scripts/cron-tasks.sh', import.meta.url));
const SEGREDO = 'segredo-de-teste-com-mais-de-trinta-e-dois-caracteres';

let site;
let pasta;
const pedidos = [];

before(async () => {
  site = createServer((req, res) => {
    pedidos.push(`${req.method} ${req.url}`);
    const autorizado = req.headers.authorization === `Bearer ${SEGREDO}`;
    res.writeHead(autorizado ? 200 : 401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(autorizado ? { ok: true } : { ok: false, error: 'Não autorizado' }));
  });
  await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve));
  pasta = await mkdtemp(join(tmpdir(), 'cron-tasks-'));
  await writeFile(join(pasta, 'docker'), '#!/bin/sh\nprintf "OUTRA=1\\n%s\\n" "$ENV_DO_SERVICO"\n');
  await chmod(join(pasta, 'docker'), 0o755);
});
after(async () => {
  await new Promise((resolve) => site.close(resolve));
  await rm(pasta, { recursive: true, force: true });
});

/** Roda o script como o cron roda; devolve código de saída e o que iria para o registro. */
function rodar(tarefa, envDoServico = `CRON_SECRET=${SEGREDO}`) {
  pedidos.length = 0;
  const env = {
    PATH: `${pasta}:${process.env.PATH}`,
    SITE_URL: `http://127.0.0.1:${site.address().port}`,
    ENV_DO_SERVICO: envDoServico,
  };
  return new Promise((resolve) => {
    execFile('bash', [SCRIPT, ...(tarefa ? [tarefa] : [])], { env }, (erro, stdout, stderr) =>
      resolve({ saida: erro?.code ?? 0, registro: stdout + stderr }));
  });
}

test('cada tarefa chama a rota dela com a chave do serviço, e a chave não vai para o registro', async () => {
  for (const [tarefa, rota] of [
    ['checkout-recovery', '/api/checkout-recovery'],
    ['email-flows', '/api/jobs?task=process-email-flows'],
  ]) {
    const { saida, registro } = await rodar(tarefa);
    assert.equal(saida, 0);
    assert.deepEqual(pedidos, [`GET ${rota}`]);
    assert.match(registro, new RegExp(`^\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d ${tarefa}: \\{"ok":true\\}\\n$`));
    assert.ok(!registro.includes(SEGREDO));
  }
});

test('sem a chave no serviço, avisa e nem chama o site', async () => {
  const { saida, registro } = await rodar('email-flows', 'CRON_SECRET=');
  assert.equal(saida, 1);
  assert.match(registro, /está sem CRON_SECRET/);
  assert.deepEqual(pedidos, []);
});

test('se o site recusar, sai com erro e o motivo fica no registro', async () => {
  const { saida, registro } = await rodar('email-flows', 'CRON_SECRET=chave-errada');
  assert.notEqual(saida, 0);
  assert.match(registro, /Não autorizado/);
  assert.match(registro, /401/);
});

test('tarefa desconhecida não chama nada', async () => {
  assert.equal((await rodar('')).saida, 2);
  assert.equal((await rodar('outra')).saida, 2);
  assert.deepEqual(pedidos, []);
});
