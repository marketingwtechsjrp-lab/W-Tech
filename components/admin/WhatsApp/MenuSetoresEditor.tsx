import React, { useEffect, useState } from 'react';
import { Plus, Save, Trash2, ToggleLeft, ToggleRight } from 'lucide-react';
import { supabase } from '../../../lib/supabaseClient';
import { saveGlobalSiteConfig } from '../../../lib/staffConfig';
import { fetchStaffDirectory, type StaffDirectoryEntry } from '../../../lib/staffDirectory';

/**
 * Editor do menu de setores do número oficial (SITE_Config.wa_menu_setores).
 * O formato é lido no servidor por api/_menuSetores.ts.
 */

interface SetorForm {
  id: string;
  titulo: string;
  descricao: string;
  atendentes: string[];
}

interface MenuForm {
  ativo: boolean;
  texto: string;
  setores: SetorForm[];
}

const CHAVE = 'wa_menu_setores';
const MAX_SETORES = 10;
const TEXTO_PADRAO = 'Olá! Aqui é a Bia, da W-Tech Brasil. 😊\n\nPara te atender mais rápido, escolha o assunto:';

const slug = (s: string): string =>
  s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'setor';

function lerMenu(raw: string | null | undefined): MenuForm {
  try {
    const obj = raw ? JSON.parse(raw) : null;
    if (obj && Array.isArray(obj.setores)) {
      return {
        ativo: obj.ativo === true,
        texto: String(obj.texto || TEXTO_PADRAO),
        setores: obj.setores.map((s: Partial<SetorForm>) => ({
          id: String(s.id || ''),
          titulo: String(s.titulo || ''),
          descricao: String(s.descricao || ''),
          atendentes: Array.isArray(s.atendentes) ? s.atendentes.map(String) : [],
        })),
      };
    }
  } catch {
    // JSON inválido: começa do zero
  }
  return { ativo: false, texto: TEXTO_PADRAO, setores: [] };
}

const inputCls =
  'w-full border border-[var(--admin-border)] rounded-lg p-2.5 text-sm bg-[var(--admin-surface-2)] outline-none';

const MenuSetoresEditor: React.FC = () => {
  const [menu, setMenu] = useState<MenuForm | null>(null);
  const [equipe, setEquipe] = useState<StaffDirectoryEntry[]>([]);
  const [salvando, setSalvando] = useState(false);
  const [aviso, setAviso] = useState('');

  useEffect(() => {
    (async () => {
      const [{ data }, users] = await Promise.all([
        supabase.from('SITE_Config').select('value').eq('key', CHAVE).maybeSingle(),
        fetchStaffDirectory(),
      ]);
      setMenu(lerMenu((data as { value?: string } | null)?.value));
      setEquipe([...users].sort((a, b) => (a.name || '').localeCompare(b.name || '')));
    })();
  }, []);

  if (!menu) return <p className="text-xs text-[var(--admin-text-secondary)]">Carregando menu de setores…</p>;

  const atualizaSetor = (i: number, patch: Partial<SetorForm>) =>
    setMenu({ ...menu, setores: menu.setores.map((s, j) => (j === i ? { ...s, ...patch } : s)) });

  const alternaAtendente = (i: number, id: string) => {
    const atual = menu.setores[i].atendentes;
    atualizaSetor(i, { atendentes: atual.includes(id) ? atual.filter((a) => a !== id) : [...atual, id] });
  };

  const salvar = async () => {
    const setores = menu.setores
      .filter((s) => s.titulo.trim())
      .map((s) => ({ ...s, titulo: s.titulo.trim(), descricao: s.descricao.trim(), id: s.id || slug(s.titulo) }));
    const ids = new Set<string>();
    for (const s of setores) {
      while (ids.has(s.id)) s.id = `${s.id}-2`;
      ids.add(s.id);
    }
    if (menu.ativo && !setores.length) {
      setAviso('Cadastre ao menos um setor antes de ligar o menu.');
      return;
    }
    setSalvando(true);
    setAviso('');
    try {
      await saveGlobalSiteConfig({ key: CHAVE, value: JSON.stringify({ ativo: menu.ativo, texto: menu.texto.trim(), setores }) });
      setMenu({ ...menu, setores });
      setAviso('Menu salvo.');
    } catch (e) {
      setAviso(`Não foi possível salvar: ${e instanceof Error ? e.message : 'erro desconhecido'}`);
    } finally {
      setSalvando(false);
    }
  };

  return (
    <div className="mt-5 rounded-lg border border-blue-200 dark:border-blue-900/40 bg-blue-50/60 dark:bg-blue-900/10 p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="font-bold text-[var(--admin-text-primary)] text-sm">Menu de setores</p>
        <button
          type="button"
          onClick={() => setMenu({ ...menu, ativo: !menu.ativo })}
          className="flex items-center gap-1.5 text-xs font-bold"
          aria-label={menu.ativo ? 'Desligar menu de setores' : 'Ligar menu de setores'}
        >
          {menu.ativo ? <ToggleRight className="text-green-600" size={26} /> : <ToggleLeft className="text-gray-400" size={26} />}
          {menu.ativo ? 'Ligado' : 'Desligado'}
        </button>
      </div>
      <p className="text-xs text-[var(--admin-text-secondary)] mt-1 mb-3">
        Quem começa um atendimento no número oficial recebe esta lista. A escolha manda o contato para a roleta dos atendentes
        marcados no setor (o dono atual é mantido se for do setor). Setor sem ninguém marcado usa a roleta geral. Até {MAX_SETORES} setores;
        o título aparece com até 24 letras.
      </p>

      <label className="block text-xs font-black text-gray-400 uppercase mb-1 tracking-widest">Texto de abertura</label>
      <textarea rows={3} className={inputCls} value={menu.texto} onChange={(e) => setMenu({ ...menu, texto: e.target.value })} />

      <div className="mt-3 space-y-3">
        {menu.setores.map((s, i) => (
          <div key={i} className="rounded-lg border border-[var(--admin-border)] bg-[var(--admin-surface-1)] p-3">
            <div className="flex items-start gap-2">
              <span className="text-xs font-black text-gray-400 pt-3 w-5">{i + 1}.</span>
              <div className="flex-1 grid grid-cols-1 md:grid-cols-2 gap-2">
                <input
                  className={inputCls}
                  maxLength={24}
                  placeholder="Título (ex.: Cursos)"
                  value={s.titulo}
                  onChange={(e) => atualizaSetor(i, { titulo: e.target.value })}
                  aria-label={`Título do setor ${i + 1}`}
                />
                <input
                  className={inputCls}
                  maxLength={72}
                  placeholder="Descrição curta (opcional)"
                  value={s.descricao}
                  onChange={(e) => atualizaSetor(i, { descricao: e.target.value })}
                  aria-label={`Descrição do setor ${i + 1}`}
                />
              </div>
              <button
                type="button"
                onClick={() => setMenu({ ...menu, setores: menu.setores.filter((_, j) => j !== i) })}
                className="p-2 text-red-500 hover:bg-red-50 dark:hover:bg-red-900/20 rounded"
                aria-label={`Remover setor ${i + 1}`}
              >
                <Trash2 size={16} />
              </button>
            </div>
            <div className="flex flex-wrap gap-1.5 mt-2 pl-7">
              {equipe.map((u) => {
                const marcado = s.atendentes.includes(u.id);
                return (
                  <button
                    type="button"
                    key={u.id}
                    onClick={() => alternaAtendente(i, u.id)}
                    className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                      marcado
                        ? 'bg-green-600 border-green-600 text-white'
                        : 'border-[var(--admin-border)] text-[var(--admin-text-secondary)] hover:border-green-500'
                    }`}
                    aria-pressed={marcado}
                  >
                    {u.name}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-3">
        {menu.setores.length < MAX_SETORES && (
          <button
            type="button"
            onClick={() => setMenu({ ...menu, setores: [...menu.setores, { id: '', titulo: '', descricao: '', atendentes: [] }] })}
            className="flex items-center gap-1.5 text-xs font-bold px-3 py-2 rounded-lg border border-[var(--admin-border)] hover:bg-[var(--admin-surface-2)]"
          >
            <Plus size={14} /> Adicionar setor
          </button>
        )}
        <button
          type="button"
          onClick={salvar}
          disabled={salvando}
          className="flex items-center gap-1.5 bg-gray-800 dark:bg-white text-white dark:text-black px-4 py-2 rounded-lg text-xs font-black uppercase tracking-widest disabled:opacity-60"
        >
          <Save size={14} /> {salvando ? 'Salvando…' : 'Salvar menu'}
        </button>
        {aviso && <span className="text-xs text-[var(--admin-text-secondary)]">{aviso}</span>}
      </div>
    </div>
  );
};

export default MenuSetoresEditor;
