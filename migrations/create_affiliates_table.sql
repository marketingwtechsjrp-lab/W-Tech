-- Lista de afiliados do painel (aba Afiliados). Antes ficava escrita no código do site, que qualquer
-- visitante baixa. Só o servidor lê (service_role), depois de conferir o login e a permissão da equipe.
CREATE TABLE IF NOT EXISTS public."SITE_Affiliates" (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL DEFAULT '',
  email text NOT NULL UNIQUE,
  company text NOT NULL DEFAULT '',
  doc text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'active',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- O padrão do banco dá acesso a todos os papéis em tabela nova: aqui ele é retirado.
ALTER TABLE public."SITE_Affiliates" ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public."SITE_Affiliates" FROM PUBLIC, anon, authenticated;
DO $$
DECLARE papel text;
BEGIN
  FOREACH papel IN ARRAY ARRAY['gestao_app', 'hermes_ro'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = papel) THEN
      EXECUTE format('REVOKE ALL ON public."SITE_Affiliates" FROM %I', papel);
    END IF;
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON public."SITE_Affiliates" TO service_role;

NOTIFY pgrst, 'reload schema';
