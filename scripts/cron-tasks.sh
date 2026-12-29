#!/usr/bin/env bash
# Tarefas diárias do site: sequências de e-mail e matrículas que pararam no pagamento.
#
# Roda no servidor, pelo /etc/cron.d/wtech (horário de Brasília). Lá fica uma cópia deste arquivo:
#   0 12 * * * root /opt/wtech/scripts/cron-tasks.sh checkout-recovery >> /var/log/wtech-cron.log 2>&1
#   0 13 * * * root /opt/wtech/scripts/cron-tasks.sh email-flows >> /var/log/wtech-cron.log 2>&1
#
# O CRON_SECRET vem do próprio serviço na hora: não fica no crontab nem aparece em `ps`.
# A versão anterior mandava a chave vazia, e o site recusou todo dia sem ninguém perceber.
set -euo pipefail

TAREFA="${1:-}"
case "$TAREFA" in
  checkout-recovery) ROTA='/api/checkout-recovery' ;;
  email-flows) ROTA='/api/jobs?task=process-email-flows' ;;
  *)
    echo 'uso: cron-tasks.sh checkout-recovery | email-flows' >&2
    exit 2
    ;;
esac

SERVICO="${SITE_SERVICO:-wtechprod_psite}"
BASE="${SITE_URL:-https://w-techbrasil.com.br}"

printf '%s %s: ' "$(date '+%F %T')" "$TAREFA"

SEGREDO=$(docker service inspect "$SERVICO" \
  --format '{{range .Spec.TaskTemplate.ContainerSpec.Env}}{{println .}}{{end}}' |
  sed -n 's/^CRON_SECRET=//p')
if [ -z "$SEGREDO" ]; then
  echo "$SERVICO está sem CRON_SECRET" >&2
  exit 1
fi

# --resolve: fala com o site por dentro do servidor, conferindo o certificado de verdade.
SAIDA=0
printf 'Authorization: Bearer %s\n' "$SEGREDO" |
  curl -sS --fail-with-body -m 290 --resolve w-techbrasil.com.br:443:127.0.0.1 -H @- "$BASE$ROTA" || SAIDA=$?
echo
exit "$SAIDA"
