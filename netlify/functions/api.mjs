/**
 * Scanner Quantitativo — backend (Netlify Function v2)
 *
 * Junta duas fontes e devolve os jogos prontos para o app:
 *   1. the-odds-api.com   -> odds reais de várias casas
 *   2. football-data.org  -> tabela casa/fora (gols marcados e sofridos)
 *
 * As duas têm plano gratuito. As chaves ficam nas variáveis de ambiente do
 * Netlify, nunca no navegador de quem abre o site.
 *
 * Rotas:
 *   GET /api/jogos?liga=brasileirao&janela=30
 *   GET /api/status
 */

export const config = { path: ['/api/jogos', '/api/status'] };

const ODDS = 'https://api.the-odds-api.com/v4';
const FD   = 'https://api.football-data.org/v4';

const LIGAS = {
  brasileirao: { odds:'soccer_brazil_campeonato',  fd:'BSA', nome:'Brasileirão Série A' },
  premier:     { odds:'soccer_epl',                fd:'PL',  nome:'Premier League' },
  laliga:      { odds:'soccer_spain_la_liga',      fd:'PD',  nome:'La Liga' },
  seriea:      { odds:'soccer_italy_serie_a',      fd:'SA',  nome:'Serie A' },
  bundesliga:  { odds:'soccer_germany_bundesliga', fd:'BL1', nome:'Bundesliga' },
  ligue1:      { odds:'soccer_france_ligue_one',   fd:'FL1', nome:'Ligue 1' }
};

/* Odds mudam rápido, tabela quase não muda. */
const TTL_ODDS = 15 * 60;
const TTL_TABELA = 6 * 60 * 60;

/* Cache em memória: sobrevive entre invocações quentes da mesma instância.
   O cache do CDN (header abaixo) é o que realmente segura a cota. */
const memoria = new Map();

export default async (request) => {
  const url = new URL(request.url);
  const rota = url.pathname.replace(/\/+$/, '').split('/').pop();

  if (rota === 'status') return json(status(), 200, 0);
  if (rota === 'jogos')  return jogos(url);
  return json({ erro: 'Rota desconhecida: ' + url.pathname }, 404, 0);
};

/* ------------------------------------------------------------------ */
function json(obj, s = 200, ttl = 0) {
  const h = {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*'
  };
  if (ttl > 0) {
    // O navegador revalida sempre; o CDN do Netlify é quem guarda.
    h['cache-control'] = 'public, max-age=0, must-revalidate';
    h['netlify-cdn-cache-control'] = `public, max-age=${ttl}, stale-while-revalidate=300`;
  } else {
    h['cache-control'] = 'no-store';
  }
  return new Response(JSON.stringify(obj, null, 2), { status: s, headers: h });
}

function status() {
  return {
    ok: true,
    ligas: Object.keys(LIGAS),
    chaves: {
      odds: process.env.ODDS_API_KEY ? 'configurada' : 'FALTANDO',
      tabela: process.env.FOOTBALL_DATA_KEY ? 'configurada' : 'FALTANDO'
    }
  };
}

async function cacheado(chave, ttl, carregar) {
  const hit = memoria.get(chave);
  if (hit && hit.ate > Date.now()) return hit.dados;
  const dados = await carregar();
  memoria.set(chave, { dados, ate: Date.now() + ttl * 1000 });
  return dados;
}

/* ------------------------------------------------------------------ */
/* endpoint principal                                                   */
/* ------------------------------------------------------------------ */
async function jogos(url) {
  const liga = url.searchParams.get('liga') || 'brasileirao';
  const janela = Math.min(+url.searchParams.get('janela') || 30, 168);
  const cfg = LIGAS[liga];
  if (!cfg) return json({ erro: `Liga desconhecida: ${liga}` }, 400);
  if (!process.env.ODDS_API_KEY)
    return json({ erro: 'ODDS_API_KEY não configurada no Netlify.' }, 500);

  let eventos, tabela = null;
  const avisos = [];

  try {
    eventos = await cacheado(`odds:${liga}`, TTL_ODDS, async () => {
      const u = `${ODDS}/sports/${cfg.odds}/odds?apiKey=${process.env.ODDS_API_KEY}`
              + `&regions=eu&markets=h2h,totals&oddsFormat=decimal&dateFormat=iso`;
      const res = await fetch(u);
      if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
      return res.json();
    });
  } catch (e) {
    return json({ erro: 'Falha ao buscar odds: ' + e.message }, 502);
  }

  if (process.env.FOOTBALL_DATA_KEY) {
    try {
      const bruto = await cacheado(`tabela:${liga}`, TTL_TABELA, async () => {
        const res = await fetch(`${FD}/competitions/${cfg.fd}/standings`,
          { headers: { 'X-Auth-Token': process.env.FOOTBALL_DATA_KEY } });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      });
      tabela = montarTabela(bruto);
    } catch (e) {
      avisos.push('Tabela indisponível (' + e.message + '). Preencha as médias de gols à mão.');
    }
  } else {
    avisos.push('FOOTBALL_DATA_KEY não configurada: sem médias de gols o app não estima λ sozinho.');
  }

  const agora = Date.now();
  const limite = agora + janela * 3600 * 1000;
  const saida = [];

  for (const ev of eventos) {
    const t = Date.parse(ev.commence_time);
    if (!(t >= agora - 2 * 3600 * 1000 && t <= limite)) continue;

    const odds = extrairOdds(ev, 'melhor');
    const oddsCons = extrairOdds(ev, 'consenso');
    if (!odds.oH) continue;                       // sem 1X2 não há o que analisar

    const j = {
      id: 'api_' + ev.id,
      casa: ev.home_team,
      fora: ev.away_team,
      camp: cfg.nome,
      hora: horaBR(t),
      inicio: ev.commence_time,
      modo: 'stats',
      odds, oddsCons,
      casas: ev.bookmakers?.length || 0,
      amostra: 0
    };

    if (tabela) {
      const c = achar(tabela.times, ev.home_team);
      const f = achar(tabela.times, ev.away_team);
      if (c && f && c.casaJ >= 3 && f.foraJ >= 3) {
        j.gmCasa = round2(c.casaGM / c.casaJ);
        j.gsCasa = round2(c.casaGS / c.casaJ);
        j.gmFora = round2(f.foraGM / f.foraJ);
        j.gsFora = round2(f.foraGS / f.foraJ);
        j.ligaCasa = tabela.mediaCasa;
        j.ligaFora = tabela.mediaFora;
        j.amostra = Math.min(c.casaJ, f.foraJ);
      } else {
        avisos.push(`Sem dados de tabela para ${ev.home_team} × ${ev.away_team}.`);
      }
    }
    saida.push(j);
  }

  saida.sort((a, b) => Date.parse(a.inicio) - Date.parse(b.inicio));

  return json({
    liga: cfg.nome,
    atualizado: new Date().toISOString(),
    total: saida.length,
    jogos: saida,
    avisos: [...new Set(avisos)],
    fonte: 'Odds: the-odds-api.com · Tabela: football-data.org'
  }, 200, TTL_ODDS);
}

/* ------------------------------------------------------------------ */
/* odds: melhor preço x consenso                                        */
/*                                                                      */
/* O EV usa o MELHOR preço (é o que você realmente apostaria). A         */
/* referência de mercado usa o CONSENSO das casas. Comparar o melhor     */
/* preço contra ele mesmo não mediria vantagem nenhuma.                 */
/* ------------------------------------------------------------------ */
function extrairOdds(ev, modo) {
  const bal = {};
  const add = (campo, preco) => {
    if (!(preco > 1.01)) return;
    (bal[campo] = bal[campo] || []).push(preco);
  };

  for (const bk of ev.bookmakers || []) {
    for (const m of bk.markets || []) {
      if (m.key === 'h2h') {
        for (const o of m.outcomes) {
          if (o.name === ev.home_team) add('oH', o.price);
          else if (o.name === ev.away_team) add('oA', o.price);
          else if (o.name === 'Draw') add('oD', o.price);
        }
      } else if (m.key === 'totals') {
        for (const o of m.outcomes) {
          const campo = campoTotal(o.point, o.name);
          if (campo) add(campo, o.price);
        }
      }
    }
  }

  const out = {};
  for (const [k, v] of Object.entries(bal)) {
    out[k] = modo === 'melhor'
      ? round2(Math.max(...v))
      : round2(v.reduce((a, b) => a + b, 0) / v.length);
  }
  return out;
}

function campoTotal(point, nome) {
  const over = /over/i.test(nome);
  const mapa = { 1.5: ['o15o', 'o15u'], 2.5: ['o25o', 'o25u'], 3.5: ['o35o', 'o35u'] };
  const par = mapa[point];
  return par ? (over ? par[0] : par[1]) : null;
}

/* ------------------------------------------------------------------ */
/* tabela casa/fora -> médias de gols                                   */
/* ------------------------------------------------------------------ */
function montarTabela(d) {
  const times = {};
  const pega = (tipo) => (d.standings || []).find(s => s.type === tipo)?.table || [];
  const base = (nome) => ({ nome, casaJ:0, casaGM:0, casaGS:0, foraJ:0, foraGM:0, foraGS:0 });

  for (const r of pega('HOME')) {
    const n = norm(r.team.name);
    times[n] = times[n] || base(r.team.name);
    times[n].casaJ = r.playedGames; times[n].casaGM = r.goalsFor; times[n].casaGS = r.goalsAgainst;
  }
  for (const r of pega('AWAY')) {
    const n = norm(r.team.name);
    times[n] = times[n] || base(r.team.name);
    times[n].foraJ = r.playedGames; times[n].foraGM = r.goalsFor; times[n].foraGS = r.goalsAgainst;
  }

  let jc = 0, gc = 0, jf = 0, gf = 0;
  for (const t of Object.values(times)) { jc += t.casaJ; gc += t.casaGM; jf += t.foraJ; gf += t.foraGM; }

  return {
    times,
    mediaCasa: jc ? round2(gc / jc) : 1.45,
    mediaFora: jf ? round2(gf / jf) : 1.15
  };
}

/* ------------------------------------------------------------------ */
/* casamento de nomes entre as duas APIs                                */
/* ------------------------------------------------------------------ */
const LIXO = /\b(fc|cf|sc|ec|ca|cr|se|ac|af|fr|fbpa|fbc|afc|clube|club|futebol|esporte|esportivo|associacao|atletica|regatas|de|da|do|dos|das|the)\b/g;

function norm(s) {
  return (s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(LIXO, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const ALIAS = {
  'athletico paranaense': 'paranaense', 'athletico pr': 'paranaense',
  'atletico paranaense': 'paranaense', 'paranaense': 'paranaense',
  'atletico mineiro': 'atletico mineiro', 'atletico mg': 'atletico mineiro',
  'rb bragantino': 'bragantino', 'red bull bragantino': 'bragantino',
  'vasco gama': 'vasco', 'vasco': 'vasco',
  'gremio porto alegrense': 'gremio',
  'sport recife': 'sport', 'sport': 'sport'
};
const alias = (n) => ALIAS[n] || n;

function achar(times, nome) {
  const alvo = alias(norm(nome));
  if (times[alvo]) return times[alvo];
  for (const [k, v] of Object.entries(times)) if (alias(k) === alvo) return v;

  // fallback: maior sobreposição de palavras, exigindo ao menos uma em comum
  const tk = new Set(alvo.split(' ').filter(w => w.length > 2));
  let melhor = null, pontos = 0;
  for (const [k, v] of Object.entries(times)) {
    const n = k.split(' ').filter(w => tk.has(w)).length;
    if (n > pontos) { pontos = n; melhor = v; }
  }
  return pontos >= 1 ? melhor : null;
}

/* ------------------------------------------------------------------ */
const round2 = (v) => Math.round(v * 100) / 100;
const horaBR = (ms) => new Intl.DateTimeFormat('pt-BR',
  { hour: '2-digit', minute: '2-digit', timeZone: 'America/Sao_Paulo' }).format(new Date(ms));
