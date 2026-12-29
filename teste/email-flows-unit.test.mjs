import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import net, { createServer } from 'node:net';
import { iniciarHarness } from './_apiHarness.mjs';

// Sequências de e-mail: o lançamento regional de uma turma e o motor diário que envia.
// O que estes testes seguram: turma repetida na mesma cidade não herda a data nem o link da
// anterior, turma que mudou de cidade não anuncia a antiga, fluxo pausado não manda nada, e-mail que
// não saiu não conta como enviado, e problema do nosso lado não tira ninguém da fila.

const COOKIE = 'wtech_staff_session=sessao-de-teste';
const CRON = { metodo: 'GET', query: { task: 'process-email-flows' }, autorizacao: `Bearer ${'c'.repeat(32)}` };
const PASSADO = '2026-01-01T00:00:00.000Z';
// Datas bem no futuro: turma que já começou não é lançada.
const TURMA_A = { id: '11111111-1111-4111-8111-111111111111', title: 'Curso de Suspensão', city: 'Fortaleza', state: 'CE', date: '2096-03-10' };
const TURMA_B = { ...TURMA_A, id: '22222222-2222-4222-8222-222222222222', date: '2097-04-20' };
const LEAD = { id: 'l1', name: 'Ana Lima', email: 'Ana@Oficina.com', status: 'New', address_city: 'Fortaleza', address_state: 'CE' };

let h;
let lancar;
let processar;
let enviar;
let correio;
let tarefa;
/** Divide os limites de tempo do envio, para o teste não esperar 12 segundos de verdade. */
let pressa = 1;

/**
 * Servidor de e-mail de mentira: recebe tudo, menos o que vai para um endereço em `recusados`
 * (endereço → resposta). `regras`: `login` recusa o login com aquela resposta, `loginMs` demora para
 * responder ao login, `mudo` conecta e não diz nada, `recusaMensagem` recusa o conteúdo com aquela
 * resposta, `demoraMs` atrasa a confirmação da mensagem, `caiEm` derruba a conexão no lugar de
 * responder ao `DATA` ou de confirmar a mensagem (`FIM`). `cortados`: quem desligou antes da confirmação.
 */
async function iniciarCorreio() {
  const entregues = [];
  const cortados = [];
  const recusados = new Map();
  const regras = {};
  const servidor = createServer((conexao) => {
    let destino = '';
    let lendoMensagem = false;
    const responder = (linha) => conexao.write(`${linha}\r\n`);
    const receber = (linha) => {
      if (lendoMensagem) {
        if (linha !== '.') return;
        lendoMensagem = false;
        if (regras.recusaMensagem) return responder(regras.recusaMensagem);
        entregues.push(destino);
        if (regras.caiEm === 'FIM') return void conexao.destroy();
        return void setTimeout(() => (conexao.destroyed ? cortados.push(destino) : responder('250 recebido')), regras.demoraMs ?? 0);
      }
      if (linha.startsWith('EHLO') && (regras.login || regras.loginMs)) return conexao.write('250-teste\r\n250 AUTH PLAIN\r\n');
      if (linha.startsWith('AUTH')) return void setTimeout(() => responder(regras.login ?? '235 ok'), regras.loginMs ?? 0);
      if (linha.startsWith('RCPT TO:')) {
        destino = linha.slice(9, linha.indexOf('>'));
        return responder(recusados.get(destino) ?? '250 ok');
      }
      if (linha === 'DATA' && regras.caiEm === 'DATA') return void conexao.destroy();
      if (linha === 'DATA') { lendoMensagem = true; return responder('354 pode mandar'); }
      if (linha === 'QUIT') return conexao.end('221 tchau\r\n');
      return responder('250 ok');
    };
    let resto = '';
    conexao.on('error', () => {});
    conexao.on('data', (pedaco) => {
      const linhas = (resto + pedaco).split('\r\n');
      resto = linhas.pop();
      linhas.forEach(receber);
    });
    if (!regras.mudo) responder('220 correio de teste');
  });
  await new Promise((pronto) => servidor.listen(0, '127.0.0.1', pronto));
  const zerar = () => {
    entregues.length = 0;
    cortados.length = 0;
    recusados.clear();
    Object.keys(regras).forEach((regra) => delete regras[regra]);
  };
  return { entregues, cortados, recusados, regras, zerar, porta: servidor.address().port, fechar: () => servidor.close() };
}

before(async () => {
  correio = await iniciarCorreio();
  // O limite de 12 s do envio deixa um temporizador ligado; solto, ele não segura o fim do teste.
  globalThis.temporizadorSolto = (fn, ms, ...resto) => setTimeout(fn, ms / pressa, ...resto).unref();
  h = await iniciarHarness(`
    export { default as lancar } from './api/launch-course-campaign.ts';
    export { processDueFlowEnrollments as processar } from './api/_flows.ts';
    export { default as tarefa } from './api/jobs.ts';
    export { sendEmail as enviar } from './api/_email.ts';
  `, { define: { setTimeout: 'temporizadorSolto', 'process.env.CRON_SECRET': JSON.stringify('c'.repeat(32)) } });
  ({ lancar, processar, tarefa, enviar } = h.modulo);
});
after(async () => {
  correio.fechar();
  await h.fechar();
});

function novaBase(extra = {}) {
  h.estado.tabelas = {
    SITE_Courses: [TURMA_A, TURMA_B],
    SITE_LandingPages: [
      { course_id: TURMA_A.id, slug: 'fortaleza-a', template: 'v1' },
      { course_id: TURMA_B.id, slug: 'fortaleza-b', template: 'v1' },
    ],
    SITE_Leads: [LEAD],
    SITE_Config: [{ key: 'brevo_enabled', value: 'true' }],
    SITE_EmailFlows: [],
    SITE_FlowSteps: [],
    SITE_FlowEnrollments: [],
    SITE_EmailLogs: [],
    ...extra,
  };
  h.estado.chamadas.length = 0;
  h.estado.falha = null;
  pressa = 1;
  h.estado.rpcs = {
    site_staff_session_validar: () => [{ id: 'u1', name: 'Fulana', email: 'f@w-tech.com', permissions: { marketing_manage_campaigns: true }, status: 'Active' }],
  };
  return h.estado.tabelas;
}

const disparar = (turma, extra = {}) => h.chamar(lancar, { courseId: turma.id, ...extra }, { cookie: COOKIE });
const passosDe = (t, flowId) => t.SITE_FlowSteps.filter((p) => p.flow_id === flowId);
const textoDe = (t, flowId) => JSON.stringify(passosDe(t, flowId));
const linksDe = (t, flowId) => [...textoDe(t, flowId).matchAll(/\/lp\/[\w-]+/g)].map(([link]) => link);

test('lançamento: turma repetida na mesma cidade ganha sequência própria, com a data e o link dela', async () => {
  const t = novaBase();
  const primeira = await disparar(TURMA_A);
  const segunda = await disparar(TURMA_B);

  assert.equal(primeira.codigo, 200);
  assert.equal(segunda.codigo, 200);
  assert.notEqual(segunda.corpo.flowId, primeira.corpo.flowId, 'não reaproveita a sequência da turma antiga');

  const novo = textoDe(t, segunda.corpo.flowId);
  assert.ok(novo.includes('20/04/2097') && novo.includes('/lp/fortaleza-b'));
  assert.ok(!novo.includes('10/03/2096') && !novo.includes('/lp/fortaleza-a'));
  assert.equal(segunda.corpo.enrolled, 1, 'quem recebeu o da turma antiga também recebe o da nova');
});

test('lançamento: relançar a mesma turma só acrescenta quem falta', async () => {
  const t = novaBase();
  const primeira = await disparar(TURMA_A);
  t.SITE_Leads.push({ ...LEAD, id: 'l2', name: 'Beto', email: 'beto@oficina.com' });
  const segunda = await disparar(TURMA_A);

  assert.equal(segunda.corpo.flowId, primeira.corpo.flowId);
  assert.equal(segunda.corpo.enrolled, 1);
  assert.equal(t.SITE_EmailFlows.length, 1);
  assert.equal(passosDe(t, primeira.corpo.flowId).length, 5, 'não repete os passos');
  assert.deepEqual(t.SITE_FlowEnrollments.map((i) => i.contact_email), ['ana@oficina.com', 'beto@oficina.com']);
});

test('lançamento: se a turma mudou de data ou de endereço, os e-mails já gravados acompanham', async () => {
  const t = novaBase();
  const { corpo } = await disparar(TURMA_A);
  const aberto = passosDe(t, corpo.flowId)[0];
  aberto.config = { ...aberto.config, body: `${aberto.config.body}<p>Texto escrito pela equipe.</p>` };

  t.SITE_Courses = [{ ...TURMA_A, date: '2096-05-02' }];
  t.SITE_LandingPages = [{ course_id: TURMA_A.id, slug: 'fortaleza-maio', template: 'v1' }];
  await disparar(TURMA_A);

  const texto = textoDe(t, corpo.flowId);
  assert.ok(texto.includes('02/05/2096') && texto.includes('/lp/fortaleza-maio'));
  assert.ok(!texto.includes('10/03/2096') && !texto.includes('/lp/fortaleza-a'));
  assert.ok(texto.includes('Texto escrito pela equipe.'), 'o que a equipe escreveu fica');
  assert.equal(t.SITE_EmailFlows.length, 1);
});

test('lançamento: a troca do link não estraga outro endereço que começa igual', async () => {
  const t = novaBase({ SITE_LandingPages: [{ course_id: TURMA_A.id, slug: 'fortaleza', template: 'v1' }] });
  const { corpo } = await disparar(TURMA_A);
  const aberto = passosDe(t, corpo.flowId)[0];
  aberto.config = { ...aberto.config, body: `${aberto.config.body}<a href="https://w-techbrasil.com.br/lp/fortaleza-avancado">Avançado</a>` };

  t.SITE_LandingPages = [{ course_id: TURMA_A.id, slug: 'fortaleza-maio', template: 'v1' }];
  await disparar(TURMA_A);

  assert.deepEqual(linksDe(t, corpo.flowId), ['/lp/fortaleza-maio', '/lp/fortaleza-avancado', '/lp/fortaleza-maio', '/lp/fortaleza-maio']);
});

for (const [caso, slug] of [['que continua o mesmo', 'curso-em-fortaleza'], ['que mudou junto', 'turma-de-fortaleza']]) {
  test(`lançamento: acertar o nome da cidade não estraga o link da página ${caso}`, async () => {
    const pagina = (endereco) => [{ course_id: TURMA_A.id, slug: endereco, template: 'v1' }];
    const t = novaBase({ SITE_Courses: [{ ...TURMA_A, city: 'fortaleza' }], SITE_LandingPages: pagina('curso-em-fortaleza') });
    const { corpo } = await disparar(TURMA_A);
    t.SITE_Courses = [TURMA_A];
    t.SITE_LandingPages = pagina(slug);
    await disparar(TURMA_A);

    assert.deepEqual(linksDe(t, corpo.flowId), Array(3).fill(`/lp/${slug}`));
    const semLinks = textoDe(t, corpo.flowId).replaceAll(`/lp/${slug}`, '');
    assert.ok(semLinks.includes('Fortaleza') && !semLinks.includes('fortaleza'), 'no texto, o nome fica certo');
  });
}

test('lançamento: lançar de novo um fluxo que estava pausado volta a enviar', async () => {
  const t = novaBase();
  const { corpo } = await disparar(TURMA_A);
  t.SITE_EmailFlows[0].status = 'Paused';
  assert.equal((await processar(50)).processed, 0);

  assert.equal((await disparar(TURMA_A)).corpo.flowId, corpo.flowId);
  assert.equal((await processar(50)).processed, 1);
});

for (const [city, state] of [['Recife', 'PE'], ['Sobral', 'CE']]) {
  test(`lançamento: turma que mudou para ${city}/${state} ganha e-mails de lá, e o anúncio da cidade antiga para`, async () => {
    const t = novaBase();
    const antiga = await disparar(TURMA_A);
    t.SITE_Leads.push({ ...LEAD, id: 'l2', name: 'Rui', email: 'rui@oficina.com', address_city: city, address_state: state });
    t.SITE_Courses = [{ ...TURMA_A, city, state }];
    const nova = await disparar(TURMA_A);

    assert.equal(nova.codigo, 200);
    assert.notEqual(nova.corpo.flowId, antiga.corpo.flowId);
    const texto = textoDe(t, nova.corpo.flowId);
    assert.ok(texto.includes(city) && !texto.includes('Fortaleza'));
    const fluxo = (id) => t.SITE_EmailFlows.find((f) => f.id === id);
    assert.deepEqual([fluxo(antiga.corpo.flowId).status, fluxo(nova.corpo.flowId).status], ['Paused', 'Active']);

    t.SITE_Courses = [TURMA_A];
    const devolta = await disparar(TURMA_A);
    assert.equal(devolta.corpo.flowId, antiga.corpo.flowId, 'voltou para a cidade: retoma os e-mails dela');
    assert.deepEqual([fluxo(antiga.corpo.flowId).status, fluxo(nova.corpo.flowId).status], ['Active', 'Paused']);
  });
}

test('lançamento: o anúncio da cidade antiga para mesmo que a nova não tenha ninguém na base', async () => {
  const t = novaBase();
  await disparar(TURMA_A);
  t.SITE_Courses = [{ ...TURMA_A, city: 'Recife', state: 'PE' }];
  assert.equal((await disparar(TURMA_A, { dryRun: true })).corpo.audienceTotal, 0);
  assert.equal(t.SITE_EmailFlows[0].status, 'Active', 'a prévia não mexe em nada');

  const { codigo, corpo } = await disparar(TURMA_A);
  assert.deepEqual([codigo, corpo.audienceTotal, t.SITE_EmailFlows.length], [200, 0, 1]);
  assert.equal(t.SITE_EmailFlows[0].status, 'Paused');
});

test('lançamento: acertar a turma vale para quem já está na fila, mesmo sem ninguém novo na base', async () => {
  const t = novaBase({
    SITE_Courses: [{ ...TURMA_A, city: 'sao paulo', state: null }],
    SITE_Leads: [{ ...LEAD, address_city: 'Sao Paulo', address_state: null }],
  });
  const antes = await disparar(TURMA_A);
  assert.equal(antes.corpo.enrolled, 1);

  t.SITE_Courses = [{ ...TURMA_A, city: 'São Paulo', state: null, date: '2096-05-02' }];
  const depois = await disparar(TURMA_A);
  assert.deepEqual([depois.codigo, depois.corpo.audienceTotal, depois.corpo.enrolled], [200, 0, 0]);
  const texto = textoDe(t, antes.corpo.flowId);
  assert.ok(texto.includes('02/05/2096') && texto.includes('São Paulo'));
  assert.ok(!texto.includes('10/03/2096') && !texto.includes('sao paulo'));
});

const GRAFIAS = [
  [{ city: 'sao paulo', state: null }, { city: 'São Paulo ', state: 'SP' }],
  [{ city: 'Fortaleza', state: 'Ceará' }, { city: 'Fortaleza', state: 'CE' }],
  [{ city: 'Mogi Mirim', state: 'SP' }, { city: 'Mogi-Mirim', state: 'SP' }],
];
for (const [antes, depois] of GRAFIAS) {
  test(`lançamento: trocar "${antes.city}/${antes.state}" por "${depois.city}/${depois.state}" não é mudar de cidade`, async () => {
    const contato = (id, { city, state }) => ({ ...LEAD, id, email: `${id}@oficina.com`, address_city: city, address_state: state });
    const t = novaBase({ SITE_Courses: [{ ...TURMA_A, ...antes }], SITE_Leads: [contato('ana', antes)] });
    const primeira = await disparar(TURMA_A);
    t.SITE_Courses = [{ ...TURMA_A, ...depois }];
    t.SITE_Leads = [contato('ana', depois), contato('beto', depois)];
    const segunda = await disparar(TURMA_A);

    assert.deepEqual([segunda.codigo, segunda.corpo.flowId, segunda.corpo.enrolled], [200, primeira.corpo.flowId, 1]);
    assert.equal(t.SITE_EmailFlows.length, 1);
    const texto = textoDe(t, primeira.corpo.flowId);
    assert.ok(texto.includes(depois.city.trim()), 'os e-mails ficam com o nome acertado');
    assert.ok(antes.city === depois.city || !texto.includes(antes.city));
  });
}

test('lançamento: se não der para parar o anúncio da cidade antiga, não cria o novo', async () => {
  const t = novaBase();
  await disparar(TURMA_A);
  t.SITE_Courses = [{ ...TURMA_A, city: 'Recife', state: 'PE' }];
  t.SITE_Leads = [{ ...LEAD, address_city: 'Recife', address_state: 'PE' }];
  h.estado.falha = 'PATCH SITE_EmailFlows';
  assert.equal((await disparar(TURMA_A)).codigo, 500);
  assert.equal(t.SITE_EmailFlows.length, 1);
});

test('lançamento: turma que já começou é recusada com o motivo, na prévia e no envio', async () => {
  const t = novaBase({ SITE_Courses: [{ ...TURMA_A, date: '2020-03-10' }] });
  for (const extra of [{ dryRun: true }, {}]) {
    const { codigo, corpo } = await disparar(TURMA_A, extra);
    assert.equal(codigo, 400);
    assert.match(corpo.error, /já começou.*10\/03\/2020/);
  }
  assert.equal(t.SITE_EmailFlows.length, 0);
});

test('lançamento: se não der para procurar o fluxo da turma, para sem criar outro', async () => {
  const t = novaBase();
  await disparar(TURMA_A);
  h.estado.falha = 'GET SITE_EmailFlows';
  const { codigo } = await disparar(TURMA_A);
  assert.equal(codigo, 500);
  assert.equal(t.SITE_EmailFlows.length, 1);
});

test('lançamento: se os e-mails não foram gravados na primeira vez, lançar de novo grava', async () => {
  const t = novaBase();
  h.estado.falha = 'POST SITE_FlowSteps';
  assert.equal((await disparar(TURMA_A)).codigo, 500);
  assert.equal(t.SITE_FlowEnrollments.length, 0, 'ninguém entra num fluxo sem e-mail');

  h.estado.falha = null;
  const { codigo, corpo } = await disparar(TURMA_A);
  assert.equal(codigo, 200);
  assert.equal(t.SITE_EmailFlows.length, 1);
  assert.equal(passosDe(t, corpo.flowId).length, 5);
  assert.equal(corpo.enrolled, 1);
});

test('lançamento: a prévia não cria nada', async () => {
  const t = novaBase();
  const { corpo } = await disparar(TURMA_A, { dryRun: true });
  assert.equal(corpo.audienceTotal, 1);
  assert.equal(corpo.lpUrl, 'https://w-techbrasil.com.br/lp/fortaleza-a');
  assert.deepEqual([t.SITE_EmailFlows.length, t.SITE_FlowSteps.length, t.SITE_FlowEnrollments.length], [0, 0, 0]);
});

function filaCom(status) {
  const passo = (flow_id) => ({ flow_id, step_order: 1, type: 'Email', config: { subject: 'Oi', body: 'Oi' } });
  const inscrito = (id, flow_id) => ({ id, flow_id, contact_email: `${id}@oficina.com`, current_step_order: 0, status: 'Active', next_run_at: PASSADO });
  return novaBase({
    SITE_EmailFlows: [{ id: 'f-ativo', status: 'Active' }, { id: 'f-outro', status }],
    SITE_FlowSteps: [passo('f-ativo'), passo('f-outro')],
    SITE_FlowEnrollments: [inscrito('segue', 'f-ativo'), inscrito('espera', 'f-outro')],
  });
}
const tentativas = (t) => t.SITE_EmailLogs.map((l) => l.recipient_email);

for (const status of ['Paused', 'Draft']) {
  test(`envio diário: fluxo ${status} não manda e-mail, e a pessoa fica na fila sem perder o passo`, async () => {
    const t = filaCom(status);
    const r = await processar(50);

    assert.equal(r.processed, 1);
    assert.deepEqual(tentativas(t), ['segue@oficina.com']);
    const parada = t.SITE_FlowEnrollments.find((i) => i.id === 'espera');
    assert.deepEqual([parada.status, parada.current_step_order, parada.next_run_at], ['Active', 0, PASSADO]);
  });
}

test('envio diário: ao reativar o fluxo, a fila dele volta a andar', async () => {
  const t = filaCom('Paused');
  await processar(50);
  t.SITE_EmailFlows[1].status = 'Active';
  await processar(50);
  assert.deepEqual(tentativas(t), ['segue@oficina.com', 'espera@oficina.com']);
});

test('envio diário: sem fluxo ativo não processa nada, e falha de leitura não passa por "nada a fazer"', async () => {
  const t = filaCom('Paused');
  t.SITE_EmailFlows[0].status = 'Paused';
  assert.equal((await processar(50)).processed, 0);
  assert.deepEqual(tentativas(t), []);

  t.SITE_EmailFlows[0].status = 'Active';
  for (const tabela of ['SITE_EmailFlows', 'SITE_FlowEnrollments']) {
    h.estado.falha = `GET ${tabela}`;
    assert.match((await processar(50)).falha, /Falha ao ler/, tabela);
  }
  h.estado.falha = 'GET SITE_Config';
  await assert.rejects(processar(50), 'sem a configuração não dá para saber se o envio está ligado');
});

test('envio diário: lançamento de turma que já começou não sai, e volta a andar se a data mudar', async () => {
  const t = filaCom('Active');
  t.SITE_EmailFlows[1].trigger_config = { course_id: TURMA_A.id, date: '10/03/2020' };
  await processar(50);
  assert.deepEqual(tentativas(t), ['segue@oficina.com']);
  assert.equal(t.SITE_FlowEnrollments.find((i) => i.id === 'espera').status, 'Active');

  t.SITE_EmailFlows[1].trigger_config.date = '10/03/2096';
  await processar(50);
  assert.deepEqual(tentativas(t), ['segue@oficina.com', 'espera@oficina.com']);

  t.SITE_EmailFlows[1].trigger_config.date = 'em breve';
  t.SITE_FlowEnrollments.push({ id: 'semdata', flow_id: 'f-outro', contact_email: 'semdata@oficina.com', current_step_order: 0, status: 'Active', next_run_at: PASSADO });
  await processar(50);
  assert.ok(tentativas(t).includes('semdata@oficina.com'), 'turma sem data marcada continua sendo anunciada');
});

const HORA = 3_600_000;
const daquiA = (ms) => new Date(Date.now() + ms).toISOString();

/** Uma pessoa numa sequência de dois e-mails com 3 dias entre eles, e o correio funcionando. */
function sequenciaDaAna(extra = {}) {
  correio.zerar();
  const email = (step_order) => ({ flow_id: 'f1', step_order, type: 'Email', config: { subject: `Aviso ${step_order}`, body: 'Oi' } });
  const t = novaBase({
    SITE_Config: Object.entries({
      saldo_reminders_enabled: 'false',
      brevo_enabled: 'true', brevo_smtp_host: '127.0.0.1', brevo_smtp_port: String(correio.porta),
      brevo_smtp_login: 'teste', brevo_smtp_key: 'teste', brevo_sender_email: 'cursos@oficina.com',
    }).map(([key, value]) => ({ key, value })),
    SITE_EmailFlows: [{ id: 'f1', status: 'Active' }],
    SITE_FlowSteps: [email(1), { flow_id: 'f1', step_order: 2, type: 'Delay', config: { value: 3, unit: 'days' } }, email(3)],
    SITE_FlowEnrollments: [{ id: 'ana', flow_id: 'f1', contact_email: 'ana@oficina.com', current_step_order: 0, status: 'Active', next_run_at: PASSADO, ...extra }],
  });
  return { t, ana: t.SITE_FlowEnrollments[0] };
}

test('envio diário: o e-mail sai, a espera de 3 dias conta e o segundo fecha a sequência', async () => {
  const { ana } = sequenciaDaAna();
  assert.deepEqual(await processar(50), { processed: 1, sent: 1, errors: 0 });
  assert.deepEqual([ana.status, ana.current_step_order], ['Active', 2]);
  const espera = new Date(ana.next_run_at) - Date.now();
  assert.ok(espera > 71 * HORA && espera <= 72 * HORA);
  assert.equal((await processar(50)).processed, 0, 'antes da hora não manda');

  ana.next_run_at = PASSADO;
  await processar(50);
  assert.deepEqual([ana.status, ana.current_step_order], ['Completed', 3]);
  assert.deepEqual(correio.entregues, ['ana@oficina.com', 'ana@oficina.com']);
});

test('envio diário: a rodada nunca começa no mesmo segundo, e a espera não ganha um dia por isso', async () => {
  const { ana } = sequenciaDaAna({ current_step_order: 2, next_run_at: daquiA(90_000) });
  assert.equal((await processar(50)).sent, 1);
  assert.equal(ana.status, 'Completed');

  sequenciaDaAna({ current_step_order: 2, next_run_at: daquiA(HORA) });
  assert.equal((await processar(50)).processed, 0, 'espera de 1 hora continua sendo de 1 hora');
});

test('envio diário: e-mail recusado não conta como enviado, e sai na rodada seguinte', async () => {
  const { t, ana } = sequenciaDaAna();
  correio.recusados.set('ana@oficina.com', '550 caixa inexistente');
  assert.deepEqual(await processar(50), { processed: 1, sent: 0, errors: 1 });
  assert.deepEqual([ana.status, ana.current_step_order], ['Active', 0], 'continua no mesmo passo');
  const espera = new Date(ana.next_run_at) - Date.now();
  assert.ok(espera > 23 * HORA && espera <= 24 * HORA, 'tenta no dia seguinte, no fim da fila');
  assert.deepEqual(t.SITE_EmailLogs.map((l) => l.status), ['Failed']);

  correio.recusados.clear();
  ana.next_run_at = PASSADO;
  assert.equal((await processar(50)).sent, 1);
  assert.equal(ana.current_step_order, 2);
  assert.equal(ana.metadata.falhas_seguidas, 0, 'depois de sair, a conta recomeça');
});

test('envio diário: endereço que recusa cinco dias seguidos sai da fila sem apagar o que já havia', async () => {
  const { ana } = sequenciaDaAna({ metadata: { origem: 'quiz' } });
  correio.recusados.set('ana@oficina.com', '550 caixa inexistente');
  for (let dia = 1; dia <= 5; dia += 1) {
    assert.equal(ana.status, 'Active', `dia ${dia}`);
    ana.next_run_at = PASSADO;
    await processar(50);
  }
  assert.deepEqual([ana.status, ana.current_step_order], ['Failed', 0]);
  assert.deepEqual(ana.metadata, { origem: 'quiz', falhas_seguidas: 5 });
  assert.equal((await processar(50)).processed, 0);
});

test('envio diário: se não der para ler os e-mails do fluxo, ninguém perde o lugar', async () => {
  const { ana } = sequenciaDaAna();
  const antes = { ...ana };
  h.estado.falha = 'GET SITE_FlowSteps';
  const r = await processar(50);
  assert.deepEqual([r.processed, r.sent, r.errors], [1, 0, 1]);
  assert.match(r.falha, /Falha ao ler/);
  assert.deepEqual(ana, antes);
});

/** Roda a tarefa uma vez por dia, com a pessoa sempre na hora de receber. */
async function rodarDias(ana, dias) {
  let ultima;
  for (let dia = 1; dia <= dias; dia += 1) {
    ana.next_run_at = PASSADO;
    ultima = await processar(50);
  }
  return ultima;
}

const esperar = (ms) => new Promise((pronto) => setTimeout(pronto, ms));

const FALHAS_NOSSAS = {
  'login recusado pelo Brevo': () => { correio.regras.login = '525 5.7.1 Unauthorized IP address'; },
  'limite diário do Brevo': () => { correio.recusados.set('ana@oficina.com', '452 limite diario atingido'); },
  'configuração sem chave': (t) => { t.SITE_Config.find((c) => c.key === 'brevo_smtp_key').value = ''; },
  'mensagem recusada pelo Brevo': () => { correio.regras.recusaMensagem = '554 5.7.1 conteudo recusado'; },
  'conexão que cai antes de a mensagem começar': () => { correio.regras.caiEm = 'DATA'; },
  'servidor de e-mail que recusa a conexão': (t) => { t.SITE_Config.find((c) => c.key === 'brevo_smtp_port').value = '1'; },
  'servidor de e-mail que não responde': () => { correio.regras.mudo = true; pressa = 40; },
  'servidor de e-mail que trava no login': () => { correio.regras.loginMs = 500; pressa = 40; },
  // Sem dono neste computador: no Mac a conexão nunca abre; no Linux é recusada na hora.
  'endereço do servidor de e-mail fora do ar': (t) => { t.SITE_Config.find((c) => c.key === 'brevo_smtp_host').value = '127.0.0.9'; pressa = 40; },
};
for (const [nome, quebrar] of Object.entries(FALHAS_NOSSAS)) {
  test(`envio diário: ${nome} não tira ninguém da fila, e tudo sai quando o envio volta`, async () => {
    const { t, ana } = sequenciaDaAna();
    const configuracao = structuredClone(t.SITE_Config);
    quebrar(t);
    const ultima = await rodarDias(ana, 6);
    assert.deepEqual([ultima.sent, ultima.errors, ana.status, ana.current_step_order], [0, 1, 'Active', 0]);
    assert.ok(ultima.falha, 'a tarefa conta que o problema é nosso');
    assert.ok(new Date(ana.next_run_at) - Date.now() > 23 * HORA, 'tenta no dia seguinte');
    await esperar(400);
    assert.deepEqual(correio.entregues, [], 'nada sai atrasado: ela receberia de novo amanhã');

    correio.zerar();
    pressa = 1;
    t.SITE_Config = configuracao;
    assert.equal((await rodarDias(ana, 1)).sent, 1);
    assert.deepEqual(correio.entregues, ['ana@oficina.com']);
  });
}

test('envio diário: quem foi reativado depois de cinco recusas não sai da fila por uma falha nossa', async () => {
  const { ana } = sequenciaDaAna({ metadata: { falhas_seguidas: 5 } });
  correio.regras.login = '525 5.7.1 Unauthorized IP address';
  await processar(50);
  assert.equal(ana.status, 'Active');
});

test('envio diário: endereço mal escrito conta como recusa do endereço, e não como problema nosso', async () => {
  const { ana } = sequenciaDaAna({ contact_email: 'ana-sem-arroba' });
  const ultima = await rodarDias(ana, 5);
  assert.deepEqual([ana.status, ana.metadata.falhas_seguidas], ['Failed', 5]);
  assert.equal(ultima.falha, undefined);
});

for (const [nome, regras] of Object.entries({
  'confirmação que demora além do limite': { demoraMs: 900 },
  'conexão que cai antes da confirmação': { caiEm: 'FIM' },
})) {
  test(`envio diário: ${nome} não faz a pessoa receber duas vezes`, async () => {
    const { ana } = sequenciaDaAna();
    pressa = 20;
    Object.assign(correio.regras, regras);
    const r = await processar(50);
    assert.deepEqual([r.sent, r.errors], [0, 1], 'não conta como enviado, porque não dá para ter certeza');
    assert.match(r.falha, /pode ter saído/);
    assert.deepEqual([ana.status, ana.current_step_order], ['Active', 2], 'mas segue para a espera seguinte');
    await esperar(400);
    assert.deepEqual(correio.cortados, [], 'mensagem que já foi aceita não é interrompida');
    assert.deepEqual(correio.entregues, ['ana@oficina.com']);
  });
}

test('envio: servidor de e-mail com dois endereços diz o motivo da falha e dá tempo a cada um', async (contexto) => {
  const { t } = sequenciaDaAna();
  t.SITE_Config.find((c) => c.key === 'brevo_smtp_host').value = 'correio.teste';
  t.SITE_Config.find((c) => c.key === 'brevo_smtp_port').value = '1';
  const procurar = dns.lookup;
  const dois = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
  contexto.mock.method(dns, 'lookup', (nome, opcoes, pronto) => (nome === 'correio.teste' ? pronto(null, dois) : procurar(nome, opcoes, pronto)));
  const conectar = contexto.mock.method(net, 'connect');

  const r = await enviar({ to: 'beto@oficina.com', subject: 'Pagamento confirmado', html: 'Oi' });
  assert.match(r.error, /ECONNREFUSED/);
  // O Node dá 250 ms a cada endereço e segue para o próximo: um servidor longe perderia a vez.
  const [opcoes] = conectar.mock.calls.map((c) => c.arguments[0]).filter((o) => o.host === 'correio.teste');
  assert.ok(opcoes?.autoSelectFamilyAttemptTimeout >= 2000, 'cada endereço tem tempo de responder');
});

test('envio avulso: quem não tenta de novo ainda recebe, mesmo que o login passe do limite', async () => {
  sequenciaDaAna();
  pressa = 40;
  correio.regras.loginMs = 500;
  const r = await enviar({ to: 'beto@oficina.com', subject: 'Pagamento confirmado', html: 'Oi' });
  assert.deepEqual([r.sent, correio.entregues.length], [false, 0]);
  await esperar(400);
  assert.deepEqual(correio.entregues, ['beto@oficina.com']);
});

test('envio diário: sem conseguir gravar, não manda', async () => {
  const { ana } = sequenciaDaAna();
  const antes = { ...ana };
  h.estado.falha = 'PATCH SITE_FlowEnrollments';
  const r = await processar(50);
  assert.deepEqual([r.sent, r.errors], [0, 1]);
  assert.ok(r.falha);
  assert.deepEqual(correio.entregues, []);
  assert.deepEqual(ana, antes);
});

test('envio diário: e-mail que saiu sem a posição ficar gravada aparece como falha', async () => {
  sequenciaDaAna();
  h.estado.falha = (metodo, tabela, corpo) => metodo === 'PATCH' && tabela === 'SITE_FlowEnrollments' && 'status' in corpo;
  const r = await processar(50);
  assert.deepEqual([r.sent, r.errors], [1, 1]);
  assert.match(r.falha, /gravar/);
});

/** A tarefa das 10h: sequências, depois saldo, depois campanhas. */
function tarefaComCampanha() {
  const { t, ana } = sequenciaDaAna();
  t.SITE_MarketingCampaigns = [{ id: 'c1', name: 'Aviso', subject: 'Aviso', content: 'Oi', channel: 'Email', status: 'Processing' }];
  t.SITE_CampaignQueue = [{ id: 'q1', campaign_id: 'c1', recipient_email: 'beto@oficina.com', status: 'Pending' }];
  return { t, ana };
}
const rodarTarefa = () => h.chamar(tarefa, undefined, CRON);

test('tarefa diária: tudo certo responde 200, com as sequências e a campanha enviadas', async () => {
  const { t } = tarefaComCampanha();
  const { codigo, corpo } = await rodarTarefa();
  assert.deepEqual([codigo, corpo.ok, corpo.sent, corpo.campaigns.emailsSent], [200, true, 1, 1]);
  assert.equal(t.SITE_CampaignQueue[0].status, 'Sent');
});

for (const tabela of ['SITE_EmailFlows', 'SITE_FlowEnrollments']) {
  test(`tarefa diária: falha ao ler ${tabela} termina em erro, mas a campanha do dia sai`, async () => {
    const { t } = tarefaComCampanha();
    h.estado.falha = `GET ${tabela}`;
    const { codigo, corpo } = await rodarTarefa();
    assert.deepEqual([codigo, corpo.ok], [500, false]);
    assert.match(corpo.error, /Falha ao ler/);
    assert.equal(corpo.balanceReminders.skipped, 'saldo_reminders disabled');
    assert.equal(t.SITE_CampaignQueue[0].status, 'Sent');
  });
}

test('tarefa diária: sem ler a configuração, para tudo e não gasta a campanha', async () => {
  const { t } = tarefaComCampanha();
  h.estado.falha = 'GET SITE_Config';
  const { codigo } = await rodarTarefa();
  assert.equal(codigo, 500);
  assert.equal(t.SITE_CampaignQueue[0].status, 'Pending');
});

test('tarefa diária: envio recusado do nosso lado termina em erro, e endereço ruim não', async () => {
  const { ana } = sequenciaDaAna();
  correio.regras.login = '535 login invalido';
  assert.equal((await rodarTarefa()).codigo, 500);

  correio.zerar();
  ana.next_run_at = PASSADO;
  correio.recusados.set('ana@oficina.com', '550 caixa inexistente');
  assert.equal((await rodarTarefa()).codigo, 200);
});

test('tarefa diária: sem a chave certa não roda', async () => {
  const { ana } = sequenciaDaAna();
  assert.equal((await h.chamar(tarefa, undefined, { ...CRON, autorizacao: 'Bearer ' })).codigo, 401);
  assert.equal(ana.current_step_order, 0);
});
