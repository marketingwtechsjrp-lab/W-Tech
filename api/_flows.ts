import { createClient } from '@supabase/supabase-js';
import { sendEmail } from './_email.js';
import { renderRawEmail } from '../lib/emailTemplates.js';

/**
 * Motor de fluxos de e-mail (follow-up).
 * Arquivo com prefixo "_" — NÃO vira rota. Usado pelo cron e pelo webhook.
 *
 * Modelo (ver email_flows_migration.sql):
 *  - SITE_EmailFlows: trigger_type, status('Active'|'Paused'|'Draft')
 *  - SITE_FlowSteps: step_order, type('Email'|'Delay'|'Condition'|'Exit'), config
 *  - SITE_FlowEnrollments: contact_email, current_step_order, status, next_run_at
 */

// Client sem schema tipado — usamos `any` para evitar que .insert/.update
// sejam inferidos como `never` (o projeto não gera tipos do banco).
type SB = any;

function getServiceClient(): SB {
    const url = process.env.VITE_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !serviceKey) throw new Error('Supabase env vars ausentes');
    return createClient(url, serviceKey);
}

const MS = { hours: 3600_000, days: 86_400_000 };

/** A rodada é diária e nunca começa no mesmo segundo: sem esta folga, "esperar 3 dias" só sairia no quarto. */
const FOLGA_DA_RODADA = 10 * 60_000;

/**
 * E-mail que não sai é tentado uma vez por dia. Só a recusa do endereço conta para desistir da pessoa
 * ('Failed'); com o Brevo fora do ar, a fila espera ele voltar.
 */
const MAX_FALHAS_SEGUIDAS = 5;

export interface ResultadoFluxos {
    processed: number;
    sent: number;
    errors: number;
    skipped?: string;
    /** Problema do nosso lado (banco, login ou limite do Brevo): a tarefa diária termina em erro. */
    falha?: string;
}

/** `data` no formato do gatilho do lançamento (dd/mm/aaaa). Sem data marcada, ainda não começou. */
export function turmaJaComecou(data: unknown): boolean {
    const [dia, mes, ano] = String(data ?? '').split('/');
    if (!ano) return false;
    return `${ano}-${mes}-${dia}` <= new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
}

const semLer = (oQue: string, erro: { message: string }): ResultadoFluxos =>
    ({ processed: 0, sent: 0, errors: 1, falha: `Falha ao ler ${oQue}: ${erro.message}` });

/**
 * Inscreve um contato em todos os fluxos Ativos de um certo gatilho.
 * Idempotente: não duplica enquanto houver inscrição Active no mesmo fluxo.
 */
export async function enrollContactInFlows(input: {
    email: string;
    name?: string;
    triggerType: 'NovoCadastro' | 'CompraRecente' | 'Inatividade' | 'Perda' | 'Tag' | 'Segmento';
    client?: SB;
}): Promise<{ enrolled: number }> {
    const supabase = input.client || getServiceClient();
    const email = (input.email || '').trim().toLowerCase();
    if (!email) return { enrolled: 0 };

    const { data: flows } = await supabase
        .from('SITE_EmailFlows')
        .select('id')
        .eq('status', 'Active')
        .eq('trigger_type', input.triggerType);

    if (!flows || flows.length === 0) return { enrolled: 0 };

    let enrolled = 0;
    for (const flow of flows as any[]) {
        // evita duplicar inscrição ativa
        const { data: existing } = await supabase
            .from('SITE_FlowEnrollments')
            .select('id')
            .eq('flow_id', flow.id)
            .eq('contact_email', email)
            .eq('status', 'Active')
            .limit(1)
            .maybeSingle();
        if (existing) continue;

        const { error } = await supabase.from('SITE_FlowEnrollments').insert([{
            flow_id: flow.id,
            contact_email: email,
            contact_name: input.name || null,
            current_step_order: 0,
            status: 'Active',
            next_run_at: new Date().toISOString()
        }]);
        if (!error) enrolled++;
    }
    return { enrolled };
}

/** Processa um lote de inscrições devidas (chamado pelo cron). */
export async function processDueFlowEnrollments(limit = 50): Promise<ResultadoFluxos> {
    const supabase = getServiceClient();
    const nowIso = new Date().toISOString();
    const prazoIso = new Date(Date.now() + FOLGA_DA_RODADA).toISOString();

    // Gate: com o Brevo desligado, NÃO processar — senão os passos avançam
    // sem nenhum e-mail sair e a sequência "queima" em silêncio.
    const { data: enabledRow, error: configErr } = await supabase
        .from('SITE_Config')
        .select('value')
        .eq('key', 'brevo_enabled')
        .maybeSingle();
    if (configErr) throw new Error(`Falha ao ler a configuração do Brevo: ${configErr.message}`);
    if (enabledRow?.value !== 'true') {
        console.log('[Flows] brevo_enabled != true — processamento adiado (inscrições preservadas).');
        return { processed: 0, sent: 0, errors: 0, skipped: 'brevo disabled' };
    }

    // Fluxo pausado ou em rascunho não envia: a inscrição espera, no mesmo passo, ele voltar a Ativo.
    // Lançamento de turma que já começou também espera: o anúncio atrasado prometeria uma vaga que passou.
    // O filtro entra na busca para a fila parada não ocupar as vagas do lote.
    const { data: fluxos, error: flowsErr } = await supabase
        .from('SITE_EmailFlows')
        .select('id, trigger_config')
        .eq('status', 'Active');
    if (flowsErr) return semLer('os fluxos ativos', flowsErr);
    const ativos = (fluxos as any[]).filter((f) => !turmaJaComecou(f.trigger_config?.date));
    if (ativos.length === 0) return { processed: 0, sent: 0, errors: 0 };

    const { data: due, error: dueErr } = await supabase
        .from('SITE_FlowEnrollments')
        .select('*')
        .eq('status', 'Active')
        .in('flow_id', ativos.map((f: { id: string }) => f.id))
        .or(`next_run_at.is.null,next_run_at.lte.${prazoIso}`)
        .order('next_run_at', { ascending: true })
        .limit(limit);
    if (dueErr) return semLer('as inscrições devidas', dueErr);

    if (!due || due.length === 0) return { processed: 0, sent: 0, errors: 0 };

    let sent = 0;
    let errors = 0;
    let falha: string | undefined;
    const falhou = (motivo: string) => {
        errors++;
        falha = motivo;
        console.error(`[Flows] ${motivo}`);
    };

    for (const enr of due as any[]) {
        try {
            const { data: steps, error: stepsErr } = await supabase
                .from('SITE_FlowSteps')
                .select('*')
                .eq('flow_id', enr.flow_id)
                .order('step_order', { ascending: true });
            if (stepsErr) {
                // Falha passageira de leitura: a pessoa fica onde está e volta na próxima rodada.
                falhou(`Falha ao ler os passos da inscrição ${enr.id}: ${stepsErr.message}`);
                continue;
            }

            // Sem conseguir gravar, não manda: a pessoa receberia o mesmo e-mail na rodada seguinte.
            const { error: semGravar } = await supabase
                .from('SITE_FlowEnrollments')
                .update({ updated_at: nowIso })
                .eq('id', enr.id);
            if (semGravar) {
                falhou(`Falha ao gravar a inscrição ${enr.id}: ${semGravar.message}`);
                continue;
            }

            const ordered = (steps || []) as any[];
            let currentOrder: number = enr.current_step_order || 0;
            let idx = ordered.findIndex((s) => s.step_order > currentOrder);
            let nextRunAt: string | null = null;
            let newStatus = 'Active';
            let emailsThisRun = 0;
            const falhasAntes: number = Number(enr.metadata?.falhas_seguidas) || 0;
            let falhas = falhasAntes;

            while (idx >= 0 && idx < ordered.length) {
                const step = ordered[idx];
                if (step.type === 'Email') {
                    if (emailsThisRun >= 5) { nextRunAt = nowIso; break; } // guard anti-burst
                    const cfg = step.config || {};
                    const { subject, html } = renderRawEmail(cfg.subject || 'Mensagem W-Tech', cfg.body || '', {
                        nome: (enr.contact_name || '').split(' ')[0] || '',
                        name: enr.contact_name || '',
                        email: enr.contact_email
                    });
                    const r = await sendEmail({ to: enr.contact_email, subject, html, type: 'flow', tentaDeNovo: true });
                    if (r.sent) {
                        sent++;
                        falhas = 0;
                    } else if (r.causa === 'destinatario') {
                        errors++;
                        falhas++;
                        if (falhas >= MAX_FALHAS_SEGUIDAS) newStatus = 'Failed';
                    } else {
                        const situacao = r.causa === 'incerto' ? 'pode ter saído, mas sem confirmação' : 'não saiu e fica para amanhã';
                        falhou(`E-mail da inscrição ${enr.id} ${situacao}: ${r.error || r.skipped}`);
                    }
                    if (!r.sent && r.causa !== 'incerto') {
                        // Não saiu: fica no mesmo passo e tenta amanhã. Indo para o fim da fila, não segura os outros.
                        nextRunAt = new Date(Date.now() + MS.days).toISOString();
                        break;
                    }
                    // Incerto segue adiante: pode ter saído, e repetir seria pior que perder.
                    emailsThisRun++;
                    currentOrder = step.step_order;
                    idx++;
                } else if (step.type === 'Delay') {
                    const cfg = step.config || {};
                    const unit: 'hours' | 'days' = cfg.unit === 'hours' ? 'hours' : 'days';
                    const value = Number(cfg.value || 1);
                    nextRunAt = new Date(Date.now() + value * MS[unit]).toISOString();
                    currentOrder = step.step_order;
                    break; // agenda e para
                } else if (step.type === 'Exit') {
                    currentOrder = step.step_order;
                    newStatus = 'Exited';
                    break;
                } else {
                    // Condition (sem tracking de open/click ainda) → passa adiante
                    currentOrder = step.step_order;
                    idx++;
                }
            }

            // Se não há mais passos à frente, completa
            if (idx >= ordered.length && newStatus === 'Active') {
                newStatus = 'Completed';
            }

            const update: any = {
                current_step_order: currentOrder,
                status: newStatus,
                updated_at: new Date().toISOString()
            };
            if (newStatus === 'Active') update.next_run_at = nextRunAt;
            if (falhas !== falhasAntes) update.metadata = { ...enr.metadata, falhas_seguidas: falhas };
            if (newStatus === 'Completed') update.completed_at = new Date().toISOString();

            const { error: posicaoErr } = await supabase.from('SITE_FlowEnrollments').update(update).eq('id', enr.id);
            if (posicaoErr) falhou(`Falha ao gravar a posição da inscrição ${enr.id}: ${posicaoErr.message}`);
        } catch (e: any) {
            falhou(`Erro na inscrição ${enr.id}: ${e?.message}`);
            await supabase.from('SITE_FlowEnrollments').update({ status: 'Failed' }).eq('id', enr.id);
        }
    }

    return { processed: due.length, sent, errors, ...(falha && { falha }) };
}
