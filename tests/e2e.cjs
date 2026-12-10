// Testes de ponta a ponta do Hoje Há Jogo.
//
//   node tests/e2e.cjs                 → contra hojehajogo.pt
//   BASE=http://localhost:4173 node tests/e2e.cjs   → contra um build local (npm run build && npm run preview)
//
// Cada teste que cria dados apaga-os no fim: o grupo (com os convidados) pela
// função apagar_grupo e a conta "e2e…" pela função apagar_conta_e2e.
// Precisa do Playwright (já instalado nas sessões do Claude; noutro sítio: npm i -D playwright).
const { chromium, devices } = require("playwright");

const BASE = process.env.BASE || "https://hojehajogo.pt";
const SUPA = "https://juoheqnocyluxsqzcdcr.supabase.co";
const KEY = "sb_publishable_63hRr7RNMV55-hY1VyaRAA_gt86VwS2"; // chave pública, já vai no site

let falhas = 0;
const ok = (nome, cond, info = "") => { console.log(`${cond ? "✅" : "❌"} ${nome}${!cond && info ? `  → ${info}` : ""}`); if (!cond) falhas++; };
const esperar = ms => new Promise(r => setTimeout(r, ms));

// Chama a API do Supabase com a sessão de quem está na página.
const api = (pg, path, opts = {}) => pg.evaluate(async ({ SUPA, KEY, path, opts }) => {
  let tok = KEY;
  for (const k of Object.keys(localStorage)) if (/^sb-.*-auth-token$/.test(k)) { try { tok = JSON.parse(localStorage.getItem(k)).access_token || tok; } catch (e) {} }
  const r = await fetch(SUPA + path, { method: opts.method || "GET", headers: { apikey: KEY, Authorization: "Bearer " + tok, "Content-Type": "application/json" }, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const t = await r.text(); try { return JSON.parse(t); } catch (e) { return t; }
}, { SUPA, KEY, path, opts });

async function novaPagina(browser) {
  const ctx = await browser.newContext({ ...devices["iPhone 13"] });
  const pg = await ctx.newPage();
  const erros = [];
  pg.on("pageerror", e => erros.push(e.message));
  return { pg, erros };
}

// ── 1. Páginas públicas ─────────────────────────────────────────────────────
async function testePublico(browser) {
  console.log("\n— Páginas públicas");
  const { pg, erros } = await novaPagina(browser);
  await pg.goto(BASE + "/?analytics=off", { waitUntil: "networkidle" });
  ok("Página inicial abre com o botão de criar jogo", await pg.getByText("Criar o meu jogo grátis").first().isVisible());
  await pg.getByText("Criar o meu jogo grátis").first().click(); await esperar(800);
  ok("Criar jogo: pede o nome", await pg.locator("#nome-jogo").isVisible());
  for (const p of ["/guias", "/privacidade"]) {
    const r = await pg.goto(BASE + p); ok(`${p} responde`, r && r.status() < 400, r && r.status());
  }
  ok("Sem erros de JavaScript", erros.length === 0, erros.join(" | "));
  await pg.context().close();
}

// ── 2. Criar jogo, confirmar, convidado, limpar ──────────────────────────────
async function testeFluxo(browser) {
  console.log("\n— Criar um jogo e usá-lo");
  const { pg, erros } = await novaPagina(browser);
  const T = Date.now() % 1e6, nome = `Teste E2E ${T}`, user = `e2e${T}`;
  let gid = null, jogador = null;
  try {
    await pg.goto(BASE + "/?analytics=off", { waitUntil: "networkidle" });
    await pg.getByText("Criar o meu jogo grátis").first().click(); await esperar(800);
    await pg.locator("#nome-jogo").fill(nome); await pg.getByText("Continuar →").click(); await esperar(600);
    const ins = pg.locator("input.text-input");
    await ins.nth(0).fill("E2E Admin"); await ins.nth(1).fill(user); await ins.nth(2).fill("teste12345");
    await pg.getByRole("button", { name: /Criar o meu jogo/ }).click();
    for (let i = 0; i < 30 && !(await pg.getByText("Seguinte →").count()); i++) await esperar(1000);
    ok("Conta e grupo criados", (await pg.getByText("Seguinte →").count()) > 0);

    const g = await api(pg, `/rest/v1/groups?select=id&name=eq.${encodeURIComponent(nome)}`);
    gid = g?.[0]?.id; ok("Grupo existe na base de dados", !!gid, JSON.stringify(g));

    // Primeiros passos
    await pg.getByText("Seguinte →").click(); await esperar(500);
    const tres = pg.getByRole("button", { name: "3€", exact: true }); if (await tres.count()) await tres.first().click();
    await pg.getByText("Seguinte →").click(); await esperar(3000);
    const feito = pg.getByText(/Feito, ir para o jogo|Agora não/).first(); if (await feito.count()) await feito.click(); await esperar(3000);
    const agoraNao = pg.getByText("Agora não").first(); if (await agoraNao.count()) { await agoraNao.click(); await esperar(800); }

    // Grupo vazio: aparece o aviso para convidar
    ok("Aviso de grupo vazio para o admin", await pg.getByText("O teu grupo ainda está vazio").count() > 0);

    // Confirmar presença
    await pg.getByRole("button", { name: /^VOU$/ }).first().click(); await esperar(2500);
    const eu = await api(pg, `/rest/v1/player_groups?select=status,is_admin&group_id=eq.${gid}&is_admin=eq.true`);
    ok("Admin fica confirmado ao tocar em VOU", eu?.[0]?.status === "in", JSON.stringify(eu));

    // Gerir: a opção de grupo aberto/fechado existe (e o grupo novo está aberto)
    await pg.getByText("⚙️ Gerir").first().click(); await esperar(800);
    await pg.getByText("Formato e equipas").first().click(); await esperar(800);
    const opcao = pg.getByText("🔒 Entrada no grupo").first();
    ok("Gerir mostra a opção Aberto/Fechado", await opcao.count() > 0);
    if (process.env.SHOT && await opcao.count()) { await opcao.scrollIntoViewIfNeeded(); await esperar(300); await pg.screenshot({ path: process.env.SHOT }); }
    await pg.getByText("⚽ Jogo").first().click().catch(() => {}); await esperar(800);

    // Um jogador novo entra pelo link de convite: sem esperar pelo admin e só com nome + password.
    const inv = await api(pg, `/rest/v1/groups?select=invite_code&id=eq.${gid}`);
    const codigo = inv?.[0]?.invite_code;
    const j = await novaPagina(browser); jogador = j.pg;
    await jogador.goto(`${BASE}/?code=${codigo}&analytics=off`, { waitUntil: "networkidle" }); await esperar(2000);
    const verificar = jogador.getByText(/Verificar código/).first(); if (await verificar.count()) { await verificar.click(); await esperar(2500); }
    await jogador.getByText(/Criar conta/).first().click(); await esperar(800);
    const jin = jogador.locator("input.text-input");
    await jin.nth(0).fill(`e2e Jogador ${T}`); await jin.nth(1).fill("teste12345");
    await jogador.getByText(/Criar conta e entrar/).click();
    let membro = null;
    for (let i = 0; i < 15 && !membro; i++) { await esperar(1000); const r = await api(pg, `/rest/v1/player_groups?select=membership_status&group_id=eq.${gid}&is_admin=eq.false`).catch(() => null); membro = Array.isArray(r) && r[0]; }
    ok("Jogador entra pelo convite logo como membro ativo", membro?.membership_status === "active", JSON.stringify(membro));

    // Jogo de teste passa para hoje: os convidados só entram depois da hora de libertação.
    const hoje = new Date().toISOString().slice(0, 10);
    await api(pg, `/rest/v1/game_info?group_id=eq.${gid}`, { method: "PATCH", body: { date: hoje, time: "23:59" } });
    await pg.reload({ waitUntil: "networkidle" }); await esperar(3000);
    const agoraNao2 = pg.getByText("Agora não").first(); if (await agoraNao2.count()) { await agoraNao2.click(); await esperar(800); }

    // Convidado
    await pg.getByText("Convidar alguém").first().click(); await esperar(600);
    const gi = pg.locator('input[placeholder="Nome do convidado..."]').first();
    await gi.fill("Convidado E2E"); await gi.press("Enter"); await esperar(2500);
    const todos = await api(pg, `/rest/v1/player_groups?select=player_id&group_id=eq.${gid}`);
    ok("Convidado adicionado ao grupo", Array.isArray(todos) && todos.length === 3, JSON.stringify(todos));

    // Fechar o jogo (no servidor) com 4 confirmados: admin + 3 convidados
    for (const n of ["Convidado E2E 2", "Convidado E2E 3"]) { await gi.fill(n); await gi.press("Enter"); await esperar(2000); }
    // Remover um convidado pela lista do admin
    await gi.fill("Remover E2E"); await gi.press("Enter"); await esperar(2000);
    if (process.env.SHOT2) { await pg.getByText("Remover E2E").first().scrollIntoViewIfNeeded(); await pg.screenshot({ path: process.env.SHOT2 }); }
    await pg.getByRole("button", { name: "Remover Remover E2E" }).click(); await esperar(600);
    await pg.getByRole("button", { name: "Remover", exact: true }).click(); await esperar(2500);
    const antesFecho = await api(pg, `/rest/v1/player_groups?select=player_id&group_id=eq.${gid}`);
    ok("Admin remove um convidado pela lista", Array.isArray(antesFecho) && antesFecho.length === 5, JSON.stringify(antesFecho));
    const conf = await api(pg, `/rest/v1/player_groups?select=status&group_id=eq.${gid}&status=eq.in`);
    ok("4 confirmados antes de fechar", Array.isArray(conf) && conf.length === 4, JSON.stringify(conf));
    const f1 = await api(pg, "/functions/v1/close-finished-games", { method: "POST", body: { group_id: gid, winner_team: "A" } });
    ok("Servidor fecha o jogo", f1?.resultado === "fechado", JSON.stringify(f1));
    const f2 = await api(pg, "/functions/v1/close-finished-games", { method: "POST", body: { group_id: gid, winner_team: "A" } });
    ok("Segundo fecho não faz nada (não duplica nem salta a semana)", f2?.resultado === "cedo", JSON.stringify(f2));
    const h = await api(pg, `/rest/v1/game_history?select=players_count,winner_team,convidados&group_id=eq.${gid}`);
    ok("Histórico: 1 jogo, 4 jogadores, vencedor A, 3 convidados", h?.length === 1 && h[0].players_count === 4 && h[0].winner_team === "A" && h[0].convidados?.length === 3, JSON.stringify(h));
    const at = await api(pg, `/rest/v1/game_attendance?select=player_id&group_id=eq.${gid}`);
    ok("Presença do admin registada uma vez", Array.isArray(at) && at.length === 1, JSON.stringify(at));
    const depois = await api(pg, `/rest/v1/player_groups?select=status&group_id=eq.${gid}`);
    ok("Lista recomeça e convidados saem", depois?.length === 2 && depois.every(x => x.status === "out"), JSON.stringify(depois));

    ok("Sem erros de JavaScript", erros.length === 0, erros.join(" | "));
  } catch (e) {
    ok("Fluxo correu sem exceções", false, e.message.split("\n")[0]); try { await (jogador||pg).screenshot({ path: "/tmp/claude-0/s/594972351980/scratchpad/falha.png" }); } catch (_) {}
  } finally {
    // Limpeza: grupo (e convidados) e depois a conta de teste.
    if (gid) { const r = await api(pg, "/rest/v1/rpc/apagar_grupo", { method: "POST", body: { p_group_id: gid } }); ok("Limpeza: grupo apagado", r === "" || r === null, JSON.stringify(r)); }
    if (jogador) { const cj = await api(jogador, "/rest/v1/rpc/apagar_conta_e2e", { method: "POST", body: {} }); ok("Limpeza: conta do jogador apagada", cj === "" || cj === null, JSON.stringify(cj)); await jogador.context().close(); }
    const c = await api(pg, "/rest/v1/rpc/apagar_conta_e2e", { method: "POST", body: {} });
    ok("Limpeza: conta de teste apagada", c === "" || c === null, JSON.stringify(c));
    await pg.context().close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try { await testePublico(browser); await testeFluxo(browser); }
  finally { await browser.close(); }
  console.log(falhas ? `\n${falhas} teste(s) falharam` : "\nTudo certo ✓");
  process.exit(falhas ? 1 : 0);
})();
