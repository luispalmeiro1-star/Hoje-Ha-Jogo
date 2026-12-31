import { useState, useEffect, useCallback, useRef, lazy, Suspense, Fragment } from "react";
import { supabase } from "./supabase.js";
// O recharts só chega quando há um gráfico no ecrã (ver GraficoLinha.jsx).
const GraficoLinha = lazy(()=>import("./GraficoLinha.jsx"));
// Enquanto o gráfico chega, guarda-lhe o espaço para a página não saltar.
const Grafico = (props) => <Suspense fallback={<div style={{height:props.altura}}/>}><GraficoLinha {...props}/></Suspense>;


// ── CONFIRMAÇÃO ───────────────────────────────────────────────────────────────
// window.confirm() é a caixa cinzenta nativa do browser, fora do sistema visual
// da app. askConfirm() é chamado em toda a parte no lugar dela; App() liga
// _confirmImpl a um modal próprio (ConfirmModal) assim que monta.
let _confirmImpl = (message)=>Promise.resolve(window.confirm(message));
function askConfirm(message, opts={}) { return _confirmImpl(message, opts); }
// askChoice: como askConfirm, mas para escolher entre várias opções (ex: "não
// vou" com ou sem motivo) em vez de um simples sim/não. Resolve para o `value`
// escolhido, ou null se cancelado.
let _choiceImpl = (message,options)=>Promise.resolve(window.confirm(message)?options[0].value:null);
function askChoice(message, options) { return _choiceImpl(message, options); }

// Somas de euros em vírgula flutuante dão coisas como 3.3000000000000003 —
// que iam parar ao botão e ao link do MBWay. Arredonda sempre a cêntimos.
const eur = (n) => Math.round(Number(n||0)*100)/100;
// "Jogo de 2026-10-07" → "Jogo de 07/10" (a descrição guarda a data ISO)
const descDivida = (s) => String(s||"").replace(/(\d{4})-(\d{2})-(\d{2})/, (_,a,m,d)=>`${d}/${m}`);

// ── EDGE FUNCTION HELPERS ─────────────────────────────────────────────────────
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || "https://juoheqnocyluxsqzcdcr.supabase.co";
const ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || "sb_publishable_63hRr7RNMV55-hY1VyaRAA_gt86VwS2";
const REGISTER_URL = `${SUPABASE_URL}/functions/v1/smooth-processor`;
const LOGIN_URL = `${SUPABASE_URL}/functions/v1/auth-login`;
const VERIFY_URL = `${SUPABASE_URL}/functions/v1/verify-invite`;
const GOOGLE_URL = `${SUPABASE_URL}/functions/v1/auth-google`;
const OPEN_JOIN_URL = `${SUPABASE_URL}/functions/v1/join-open-game`;
const RESET_REQUEST_URL = `${SUPABASE_URL}/functions/v1/request-password-reset`;

async function callGoogleAuth(access_token) {
  const res = await fetch(GOOGLE_URL, {
    method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": `Bearer ${ANON_KEY}`},
    body: JSON.stringify({access_token})
  });
  return await res.json();
}

async function callVerifyInvite(code) {
  const res = await fetch(VERIFY_URL, {
    method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": `Bearer ${ANON_KEY}`},
    body: JSON.stringify({code})
  });
  return await res.json();
}

async function callRegister(data) {
  const res = await fetch(REGISTER_URL, {
    method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": `Bearer ${ANON_KEY}`},
    body: JSON.stringify(data)
  });
  return await res.json();
}

async function callOpenJoin(payload) {
  const res = await fetch(OPEN_JOIN_URL, {
    method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": `Bearer ${ANON_KEY}`},
    body: JSON.stringify(payload)
  });
  return await res.json();
}

// Normaliza um username para a única forma que a base de dados aceita:
// minúsculas, sem acentos, sem espaços, e só letras, números, _ ou -.
//
// Foi por falta disto que se perdeu um jogador. Escreveu "joao pedro giro" com
// espaços: a criação de conta foi recusada, e as tentativas de login seguintes
// foram procurar o nome com os espaços, que nunca poderia existir. Cada ecrã
// limpava o username à sua maneira — um tirava espaços, os outros não, e
// nenhum tirava acentos — por isso agora passam todos por aqui. A mesma função
// existe igual nas edge functions, que são a autoridade.
function normalizeUsername(raw) {
  return (raw || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")  // "joão" → "joao"
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 20);
}

// Um pedido sem limite de tempo fica pendurado para sempre quando a rede do
// telemóvel falha a meio ou o servidor demora (já houve um login de 37 s): a
// pessoa via o botão a "pensar" sem nunca sair dali. Agora desiste ao fim de
// 12 s, tenta mais uma vez, e só então diz que a ligação está lenta.
async function callLogin(username, password, group_id=null) {
  for(let tentativa=1; tentativa<=2; tentativa++){
    const ctrl = new AbortController();
    const relogio = setTimeout(()=>ctrl.abort(), 12000);
    try{
      const res = await fetch(LOGIN_URL, {
        method: "POST",
        headers: {"Content-Type": "application/json", "Authorization": `Bearer ${ANON_KEY}`},
        body: JSON.stringify({username, password, group_id}),
        signal: ctrl.signal
      });
      return await res.json();
    }catch(e){
      if(tentativa===2) return {error:"A ligação está lenta. Verifica a internet e tenta outra vez."};
    }finally{ clearTimeout(relogio); }
  }
}

async function callRequestPasswordReset(username) {
  const res = await fetch(RESET_REQUEST_URL, {
    method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": `Bearer ${ANON_KEY}`},
    body: JSON.stringify({username})
  });
  return await res.json();
}

async function callResetPassword(token, new_password) {
  const res = await fetch(RESET_REQUEST_URL, {
    method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": `Bearer ${ANON_KEY}`},
    body: JSON.stringify({action:"reset", token, new_password})
  });
  return await res.json();
}

// Pede ao servidor um link de uso único para o admin mandar à pessoa.
//
// Vai com a SESSÃO do admin e não com a chave pública: é assim que o servidor
// confirma que quem pede é mesmo admin do grupo daquele jogador. Com a chave
// pública, qualquer pessoa podia gerar um link de reposição para qualquer
// conta.
async function callAdminResetLink(playerId) {
  const {data:{session}} = await supabase.auth.getSession();
  if(!session?.access_token) return {error:"A tua sessão expirou. Volta a entrar."};
  const res = await fetch(RESET_REQUEST_URL, {
    method: "POST",
    headers: {"Content-Type": "application/json", "Authorization": `Bearer ${session.access_token}`},
    body: JSON.stringify({action:"admin_link", player_id: playerId})
  });
  return await res.json();
}

// Avisa o admin de um pedido de entrada sem fazer a pessoa esperar por isso
// (eram vários segundos no ecrã antes do "Pedido enviado"). O keepalive deixa
// o pedido terminar mesmo com a página a recarregar logo a seguir.
async function avisarPedidoEntrada(groupId) {
  try {
    const {data:{session}} = await supabase.auth.getSession();
    fetch(`${SUPABASE_URL}/functions/v1/notify-membership`, {
      method:"POST", keepalive:true,
      headers:{"Content-Type":"application/json","apikey":ANON_KEY,"Authorization":`Bearer ${session?.access_token||ANON_KEY}`},
      body:JSON.stringify({action:"request",group_id:groupId}),
    }).catch(()=>{});
  } catch(e) {}
}

function mensagemReposicao(nome, link) {
  return `Olá${nome?" "+nome.split(" ")[0]:""}! Aqui tens o link para escolheres uma password nova na Hoje Há Jogo:\n\n${link}\n\nO link só funciona uma vez e expira em 30 minutos.`;
}

// Botão que abre o WhatsApp com o link já escrito. Se a pessoa não tiver
// telemóvel na ficha, abre o WhatsApp à mesma e a mensagem fica pronta para o
// admin escolher o contacto.
function BotaoEnviarLink({playerId, nome, showToast}) {
  const [aGerar,setAGerar]=useState(false);
  const enviar=async()=>{
    setAGerar(true);
    const r=await callAdminResetLink(playerId);
    setAGerar(false);
    if(r?.error||!r?.link){ showToast(r?.error||"Não foi possível gerar o link","err"); return; }
    const texto=encodeURIComponent(mensagemReposicao(r.name||nome, r.link));
    const numero=(r.phone||"").replace(/\D/g,"");
    // Números portugueses vêm sem indicativo; o WhatsApp precisa dele.
    const destino=numero?(numero.length===9?`351${numero}`:numero):"";
    window.open(destino?`https://wa.me/${destino}?text=${texto}`:`https://wa.me/?text=${texto}`,"_blank","noopener");
  };
  return (
    <button onClick={enviar} disabled={aGerar} style={{display:"flex",alignItems:"center",justifyContent:"center",gap:7,padding:"9px 12px",background:aGerar?"#1c3d2a":"#25D366",border:"none",borderRadius:9,color:"#052e16",fontWeight:800,fontSize:12,cursor:aGerar?"default":"pointer",whiteSpace:"nowrap"}}>
      <WhatsAppIcon size={15}/> {aGerar?"A gerar...":"Enviar link"}
    </button>
  );
}

// Tirar ao admin o trabalho de ir ao WhatsApp escrever "ainda não pagaste" a
// cada pessoa — um toque abre a conversa já com a mensagem pronta. Sem
// número guardado, abre o WhatsApp na mesma (a pessoa escolhe o contacto).
function BotaoLembrarDivida({nome, total, phone}) {
  const lembrar=()=>{
    const texto=encodeURIComponent(`Olá ${nome}! Só a lembrar que tens ${total}€ em aberto na Hoje Há Jogo 🙂`);
    const numero=(phone||"").replace(/\D/g,"");
    const destino=numero?(numero.length===9?`351${numero}`:numero):"";
    window.open(destino?`https://wa.me/${destino}?text=${texto}`:`https://wa.me/?text=${texto}`,"_blank","noopener");
  };
  return (
    <button onClick={lembrar} aria-label={`Lembrar ${nome} da dívida`} title="Lembrar por WhatsApp" style={{display:"flex",alignItems:"center",justifyContent:"center",gap:5,padding:"6px 9px",background:"#25D366",border:"none",borderRadius:8,color:"#052e16",fontWeight:800,fontSize:11,cursor:"pointer",whiteSpace:"nowrap"}}>
      <WhatsAppIcon size={13}/> Lembrar
    </button>
  );
}

// Troca o token emitido pelo auth-login/smooth-processor por uma sessão real e
// verificada do Supabase — é isto que permite às regras de acesso da base de
// dados saber quem está de facto a pedir os dados, em vez de confiarem apenas
// na chave pública partilhada por toda a gente.
async function establishSession(session) {
  if (!session?.token_hash) return;
  try { await Promise.race([supabase.auth.verifyOtp({type:"magiclink", token_hash: session.token_hash}), new Promise((_,rej)=>setTimeout(()=>rej(new Error("tempo esgotado")),12000))]); }
  catch(e){ console.error("Erro ao estabelecer sessão:", e); }
}

// Corre uma função com o SDK da OneSignal assim que ele estiver pronto, e
// desiste ao fim de 10 segundos. A desistência importa: sem ela, um SDK que não
// carregue (rede em baixo, bloqueador de anúncios) deixava o botão de ativar as
// notificações preso em "A pedir..." para sempre.
function comOneSignal(fn) {
  return new Promise((resolve) => {
    let terminado = false;
    const acabar = () => { if(!terminado){ terminado = true; resolve(); } };
    const relogio = setTimeout(acabar, 10000);
    try{
      window.OneSignalDeferred = window.OneSignalDeferred || [];
      window.OneSignalDeferred.push(async function(OneSignal) {
        try{ await fn(OneSignal); }catch(err){}
        clearTimeout(relogio);
        acabar();
      });
    }catch(e){ clearTimeout(relogio); acabar(); }
  });
}

// Associa este dispositivo ao jogador/grupo no OneSignal, para que as
// notificações push (enviadas por grupo) o encontrem. Tem de ser chamada em
// TODOS os pontos onde alguém fica autenticado — login, registo, convite e
// restauro de sessão — não só no formulário de login.
//
// NÃO pede a permissão. Antes pedia, no instante do login, e isso custou caro:
// o aviso do browser aparecia sem contexto nenhum e quem carregava em
// "Bloquear" ficava inalcançável para sempre — nem esta app nem nenhum código
// pode voltar a perguntar depois de um bloqueio. A 13/09/2026 só 3 das 20
// contas vivas conseguiam receber alguma coisa. O pedido passa a ser feito só
// pelo cartão que explica ao que vem, e só quando a pessoa lhe toca.
// As etiquetas do OneSignal são escritas pelo browser, o que quer dizer que
// qualquer telemóvel pode afirmar ser o jogador 497. Para "o jogo é amanhã" isso
// não tem importância nenhuma; para o link que repõe uma password, tinha toda:
// bastava pôr a etiqueta de outra pessoa e o link de reposição dela chegava ao
// nosso telemóvel. Esta tabela guarda a mesma ligação de um lado em que se pode
// confiar — é escrita aqui, já com a sessão da pessoa iniciada, e as regras de
// acesso não deixam ninguém apontar um aparelho a outra conta.
async function registarAparelho(playerId) {
  try {
    const subId = window.OneSignal?.User?.PushSubscription?.id;
    if(!subId) return;
    await supabase.from("push_devices")
      .upsert({player_id:Number(playerId), subscription_id:subId, updated_at:new Date().toISOString()},
              {onConflict:"subscription_id"});
  } catch(e) {
    // Não é crítico ao ponto de estragar o login: se falhar, a pessoa continua
    // a receber as notificações normais, só não tem recuperação pelo aparelho.
    console.warn("não foi possível registar o aparelho para notificações", e);
  }
}

function linkOneSignal(playerId, groupId=null) {
  return comOneSignal(async (OneSignal) => {
    if(OneSignal.Notifications.permission!==true) return;
    await OneSignal.User.addTag("player_id",String(playerId));
    if(groupId) await OneSignal.User.addTag("group_id",String(groupId));
    await registarAparelho(playerId);
  });
}

// Pede mesmo a permissão e, se for dada, marca logo o dispositivo. Só deve ser
// chamada a partir de um toque da pessoa — nunca sozinha.
function pedirPermissaoNotificacoes(playerId, groupId=null) {
  return comOneSignal(async (OneSignal) => {
    if(OneSignal.Notifications.permission!==true) await OneSignal.Notifications.requestPermission();
    if(OneSignal.Notifications.permission===true){
      await OneSignal.User.addTag("player_id",String(playerId));
      if(groupId) await OneSignal.User.addTag("group_id",String(groupId));
      await registarAparelho(playerId);
    }
  });
}

// Hashing de password no mesmo formato usado pelo auth-login/smooth-processor
// (pbkdf2$iterações$sal$hash) — usado quando o próprio cliente escreve
// diretamente uma nova password (reset pelo admin, alteração no perfil), para
// nunca guardar a password em texto simples na base de dados.
const PBKDF2_ITERATIONS = 100000;
function randomSaltHex() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes).map(b=>b.toString(16).padStart(2,"0")).join("");
}
async function pbkdf2Hex(password, saltHex, iterations) {
  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const saltBytes = new Uint8Array(saltHex.match(/.{2}/g).map(b=>parseInt(b,16)));
  const bits = await crypto.subtle.deriveBits({name:"PBKDF2", salt:saltBytes, iterations, hash:"SHA-256"}, keyMaterial, 256);
  return Array.from(new Uint8Array(bits)).map(b=>b.toString(16).padStart(2,"0")).join("");
}
async function hashPassword(password) {
  const salt = randomSaltHex();
  const hash = await pbkdf2Hex(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt}$${hash}`;
}

// Tira TODOS os espaços, não só os das pontas.
//
// A 14/09/2026 isto deixou um jogador de fora na véspera do jogo: o admin
// escreveu "Patarra1!" no telemóvel, o teclado acrescentou um espaço depois da
// palavra sugerida, e ficou guardado "Patarra 1!". A app dizia "atualizada ✓",
// o jogador tentava entrar e falhava, e ninguém tinha como ver a diferença —
// uma password nunca se mostra a ninguém depois de guardada.
function limparPassword(raw) {
  return (raw || "").replace(/\s+/g, "");
}

// ── Medir onde é que as pessoas se perdem ───────────────────────────────────
//
// Duas pessoas chegaram à app sozinhas e desapareceram as duas sem se saber em
// que passo. Isto marca o caminho — não para saber QUEM, mas para saber ONDE.
//
// Não guarda nada de pessoal: o nome do passo e um número aleatório que só
// serve para ligar entre si os passos da mesma visita. Respeita a mesma
// exclusão que as visitas (hojehajogo.pt/?analytics=off), para os telemóveis
// de quem faz a app não falsearem as contas — com estes números, três testes
// chegavam para inventar um funil que não existe.
const SESSAO_KEY = "hhj_sessao_funil";
function idDaVisita() {
  try {
    let s = sessionStorage.getItem(SESSAO_KEY);
    if (!s) { s = Math.random().toString(36).slice(2, 12); sessionStorage.setItem(SESSAO_KEY, s); }
    return s;
  } catch (e) { return null; }
}
function marcarPasso(passo) {
  try {
    if (localStorage.getItem("hhj_analytics_optout") === "1") return;
  } catch (e) { /* janela privada: contar é o comportamento certo */ }
  // Dispara e segue. Isto nunca pode atrasar nem partir o que a pessoa está a
  // fazer — é medição, não é funcionalidade.
  // Devolve a promessa para quem precisa de esperar por ela (ver "grupo_criado").
  return supabase.from("funil").insert({ passo, sessao: idDaVisita() })
    .then(() => {}, () => {});
}

// Mostra ao admin a password que FICOU MESMO GUARDADA, para ele copiar em vez
// de a reescrever de cabeça. É a outra metade da correção: sem isto, continua
// a definir uma password às cegas.
function PasswordDefinida({nome, valor, onFechar, showToast}) {
  if(!valor) return null;
  return (
    <div style={{width:"100%",marginTop:8,background:"rgba(74,222,128,0.09)",border:"1px solid rgba(74,222,128,0.42)",borderRadius:10,padding:"10px 12px"}}>
      <div style={{fontSize:11,color:"#4ade80",fontWeight:800,marginBottom:6}}>✓ Password de {nome} definida</div>
      <div style={{display:"flex",gap:6,alignItems:"center"}}>
        <code style={{flex:1,minWidth:0,background:"#0a0b08",border:"1px solid #262626",borderRadius:8,padding:"8px 10px",fontSize:14,color:"#fff",fontFamily:"monospace",wordBreak:"break-all"}}>{valor}</code>
        <button onClick={()=>{navigator.clipboard.writeText(valor);showToast("Password copiada ✓");}} style={{background:"rgba(212,175,55,0.15)",border:"1px solid #d4af37",borderRadius:8,padding:"8px 10px",color:"#d4af37",fontWeight:700,fontSize:11,cursor:"pointer",whiteSpace:"nowrap"}}>
          <Icon name="copy" size={13}/> Copiar
        </button>
        <button className="icon-ghost" onClick={onFechar}><Icon name="x" size={13}/></button>
      </div>
      <div style={{fontSize:10.5,color:"#aab3a3",marginTop:6}}>Copia e envia-lha tal e qual. É esta que funciona.</div>
    </div>
  );
}

const PLAYER_COLS = "id,name,is_admin,paid,status,is_guest,invited_by,invited_by_id,confirmed_at,avatar_color,total_games,total_paid,position,team,current_streak,best_streak,username,phone,group_id,available,zone,avatar_url,availability_days,availability_notes,zone_contact,email,google_id,onboarding_seen";

const MAX_PLAYERS = 15;
const MIN_PLAYERS = 10;
const COST = 3;
const DEFAULT_RENT = 22;
const AVATAR_COLORS = ["#1ea851","#2563eb","#7c3aed","#dc2626","#d97706","#0891b2","#be185d","#065f46"];
// Paleta segura para a cor de equipa escolhida pelo admin: nenhuma delas
// colide com uma cor já reservada no sistema (dourado da contagem/CTA,
// verde-sólido de "confirmar presença", azul do guarda-redes).
const TEAM_COLOR_PRESETS = [
  { hex: "#dc2626", bg: "rgba(220,38,38,0.15)",  border: "#dc2626", text: "#f87171" },
  { hex: "#7c3aed", bg: "rgba(124,58,237,0.15)", border: "#7c3aed", text: "#c4b5fd" },
  { hex: "#ea580c", bg: "rgba(234,88,12,0.15)",  border: "#ea580c", text: "#fdba74" },
  { hex: "#be185d", bg: "rgba(190,24,93,0.15)",  border: "#be185d", text: "#f9a8d4" },
  { hex: "#0891b2", bg: "rgba(8,145,178,0.15)",  border: "#0891b2", text: "#67e8f9" },
  { hex: "#581c87", bg: "rgba(88,28,135,0.15)",  border: "#581c87", text: "#d8b4fe" },
];
// Antes a Equipa A tinha o verde-sólido (#1ea851) como cor por omissão — a
// mesma cor reservada ao gesto de "confirmar presença" no DESIGN.md. Corrigido
// de caminho ao dar às equipas uma cor configurável: a omissão passa a ser o
// vermelho, que não tem nenhum significado reservado no resto da app.
const DEFAULT_TEAM_COLORS = [TEAM_COLOR_PRESETS[0], TEAM_COLOR_PRESETS[1], TEAM_COLOR_PRESETS[2]];
// Nome e cor de cada equipa (A/B/C) são fixos por grupo (guardados em
// groups.team_config), não por jogo — como uma camisola que não muda de
// semana para semana, mesmo que os jogadores sejam outros.
function teamLabel(teamConfig, letter) {
  return teamConfig?.[letter]?.name?.trim() || `Equipa ${letter}`;
}
function teamStyle(teamConfig, letter, index) {
  const cfg = teamConfig?.[letter];
  const preset = TEAM_COLOR_PRESETS.find(p=>p.hex===cfg?.color) || DEFAULT_TEAM_COLORS[index] || DEFAULT_TEAM_COLORS[0];
  return { ...preset, label: teamLabel(teamConfig, letter) };
}

const SPORT_CONFIG = {
  futsal: {
    label: "Futsal",
    defaultMaxPlayers: 12,
    teamSize: 5,
    threeTeamsFrom: 15,
    gkPosition: "GR",
    positions: ["Polivalente", "GR"],
  },
  futebol5: {
    label: "Futebol de 5",
    defaultMaxPlayers: 10,
    teamSize: 5,
    threeTeamsFrom: 15,
    gkPosition: "Guarda-Redes",
    positions: ["Polivalente", "Guarda-Redes"],
  },
  futebol7: {
    label: "Futebol de 7",
    defaultMaxPlayers: 14,
    teamSize: 7,
    threeTeamsFrom: 21,
    gkPosition: "Guarda-Redes",
    positions: ["Guarda-Redes", "Defesa", "Médio", "Avançado"],
  },
  futebol11: {
    label: "Futebol de 11",
    defaultMaxPlayers: 24,
    teamSize: 11,
    threeTeamsFrom: 34,
    gkPosition: "Guarda-Redes",
    positions: ["Guarda-Redes", "Defesa Central", "Lateral Direito", "Lateral Esquerdo", "Médio Defensivo", "Médio Centro", "Médio Ofensivo", "Extremo Direito", "Extremo Esquerdo", "Avançado"],
  },
};
function sportConfig(sportType) { return SPORT_CONFIG[sportType] || SPORT_CONFIG.futsal; }
// Número de equipas escolhido pelo admin (Gerir → Formato e equipas).
// null = automático (2 até ao limite do desporto, 3 a partir daí).
let EQUIPAS_FIXAS = null;
function numTeamsFor(count, sportType) { if (EQUIPAS_FIXAS === 2 || EQUIPAS_FIXAS === 3) return EQUIPAS_FIXAS; return count >= sportConfig(sportType).threeTeamsFrom ? 3 : 2; }

// Escreve uma Date como AAAA-MM-DD a partir do dia local. É preciso fazê-lo à
// mão: toISOString() converte para UTC primeiro e, com Portugal uma hora à
// frente no verão, a meia-noite de dia 9 passa a 23h de dia 8 — cada salto de
// semana perdia um dia, e ao fim de algumas semanas o histórico deixava de
// cair nos dias de jogo.
function toDateStr(date) {
  const y=date.getFullYear();
  const m=String(date.getMonth()+1).padStart(2,"0");
  const d=String(date.getDate()).padStart(2,"0");
  return `${y}-${m}-${d}`;
}
function nextWednesday() {
  const now = new Date();
  const diff = (3 - now.getDay() + 7) % 7 || 7;
  const d = new Date(now); d.setDate(now.getDate() + diff);
  return toDateStr(d);
}
function prevWeek(dateStr) {
  const [y,m,d] = dateStr.split("-").map(Number);
  const date = new Date(y,m-1,d); date.setDate(date.getDate()-7);
  return toDateStr(date);
}
function nextWeek(dateStr) {
  const [y,m,d] = dateStr.split("-").map(Number);
  const date = new Date(y,m-1,d); date.setDate(date.getDate()+7);
  return toDateStr(date);
}
function formatDisplayDate(dateStr) {
  if (!dateStr) return "";
  const [y,m,d] = dateStr.split("-").map(Number);
  return new Date(y,m-1,d).toLocaleDateString("pt-PT",{weekday:"long",day:"numeric",month:"long"});
}
// Escapar vírgulas, ponto-e-vírgula, barras invertidas e quebras de linha —
// o formato .ics exige isto em qualquer campo de texto livre (RFC 5545).
function escapeICS(str="") {
  return String(str).replace(/\\/g,"\\\\").replace(/,/g,"\\,").replace(/;/g,"\\;").replace(/\n/g,"\\n");
}
// Gera um ficheiro .ics para adicionar o jogo ao calendário do telemóvel —
// hora local "flutuante" (sem Z nem TZID), que é como a generalidade dos
// calendários interpreta um evento sem fuso horário explícito: a hora que
// aparece é exatamente a hora que foi escrita, não precisa de conversão.
function buildGameICS({date, time, location, appName, durationHours=3.5}) {
  const [y,m,d]=(date||"").split("-").map(Number);
  const [h,min]=(time||"00:00").split(":").map(Number);
  if(!y||!m||!d) return null;
  const start=new Date(y,m-1,d,h||0,min||0);
  const end=new Date(start.getTime()+durationHours*60*60*1000);
  const fmt=(dt)=>`${dt.getFullYear()}${String(dt.getMonth()+1).padStart(2,"0")}${String(dt.getDate()).padStart(2,"0")}T${String(dt.getHours()).padStart(2,"0")}${String(dt.getMinutes()).padStart(2,"0")}00`;
  const nome=appName||"Hoje Há Jogo";
  const lines=[
    "BEGIN:VCALENDAR","VERSION:2.0","PRODID:-//Hoje Ha Jogo//PT","CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${date}-${time}@hojehajogo.pt`,
    `DTSTAMP:${new Date().toISOString().replace(/[-:]/g,"").replace(/\.\d{3}/,"")}`,
    `DTSTART:${fmt(start)}`,
    `DTEND:${fmt(end)}`,
    `SUMMARY:${escapeICS(`⚽ ${nome}`)}`,
    location?`LOCATION:${escapeICS(location)}`:null,
    `DESCRIPTION:${escapeICS("Confirma presença na app Hoje Há Jogo: https://hojehajogo.pt")}`,
    "END:VEVENT","END:VCALENDAR",
  ].filter(Boolean);
  return lines.join("\r\n");
}
function downloadGameICS(gameInfo) {
  const ics=buildGameICS({date:gameInfo.date,time:gameInfo.time,location:gameInfo.location,appName:gameInfo.app_name});
  if(!ics) return false;
  const blob=new Blob([ics],{type:"text/calendar;charset=utf-8"});
  const url=URL.createObjectURL(blob);
  const a=document.createElement("a");
  a.href=url; a.download=`jogo-${gameInfo.date}.ics`;
  // Safari/iOS cancela o download se o link não estiver na página ou se o
  // endereço for revogado antes de o browser o ir buscar.
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),10000);
  return true;
}
async function openLocationInMaps(location) {
  if(!location) return;
  const escolha=await askChoice(`Abrir "${location}" em:`,[
    {label:"🗺️ Google Maps",value:"maps"},
    {label:"🚗 Waze",value:"waze"},
  ]);
  if(!escolha) return;
  const q=encodeURIComponent(location);
  const url=escolha==="waze"?`https://waze.com/ul?q=${q}&navigate=yes`:`https://www.google.com/maps/search/?api=1&query=${q}`;
  window.open(url,"_blank","noopener");
}
function formatTime(ts) {
  if(!ts) return "";
  return new Date(ts).toLocaleTimeString("pt-PT",{hour:"2-digit",minute:"2-digit"});
}
function countdown(dateStr, timeStr) {
  if (!dateStr||!timeStr) return "—";
  const [h,min] = timeStr.split(":").map(Number);
  const [y,mo,d] = dateStr.split("-").map(Number);
  const diff = new Date(y,mo-1,d,h,min) - new Date();
  if (diff<=0) return "A DECORRER ⚽";
  const days=Math.floor(diff/86400000), hours=Math.floor((diff%86400000)/3600000), mins=Math.floor((diff%3600000)/60000);
  if (days>0) return `${days}D ${hours}H`;
  if (hours>0) return `${hours}H ${mins}M`;
  return `${mins} MIN`;
}
function sortedConfirmed(players) {
  const members = players.filter(p=>p.status==="in"&&!p.is_guest).sort((a,b)=>a.confirmed_at-b.confirmed_at);
  const guests  = players.filter(p=>p.status==="in"&& p.is_guest).sort((a,b)=>a.confirmed_at-b.confirmed_at);
  return [...members,...guests];
}
// Onde é que esta pessoa pode votar no MVP: no jogo atual (90min depois do
// início, enquanto ainda está confirmada) ou, até 12h depois de fechar, no
// último jogo que jogou de facto (game_attendance é o registo permanente,
// diferente do player_groups.status que já foi reposto para "fora").
function mvpVotingContext(gameInfo,confirmed,lastClosedGame,userId) {
  const [gy,gm,gd]=(gameInfo.date||"").split("-").map(Number);
  const [gh,gmin]=(gameInfo.time||"22:30").split(":").map(Number);
  const gameEnd=new Date(new Date(gy,gm-1,gd,gh,gmin).getTime()+90*60000);
  if(confirmed.length>=MIN_PLAYERS&&new Date()>=gameEnd&&confirmed.some(p=>p.id===userId)){
    return {gameDate:gameInfo.date,confirmed};
  }
  if(lastClosedGame&&lastClosedGame.attendance.some(a=>a.player_id===userId)){
    return {gameDate:lastClosedGame.date,confirmed:lastClosedGame.attendance.map(a=>({id:a.player_id,name:a.player_name,is_guest:false})),isPastGame:true,closedAt:lastClosedGame.closedAt};
  }
  return null;
}
// Para quem enviar o aviso "MVP aberto para votação": os mesmos critérios de
// mvpVotingContext, mas sem depender de um jogador em concreto.
function mvpAudienceIds(gameInfo,confirmed,lastClosedGame) {
  const [gy,gm,gd]=(gameInfo.date||"").split("-").map(Number);
  const [gh,gmin]=(gameInfo.time||"22:30").split(":").map(Number);
  const gameEnd=new Date(new Date(gy,gm-1,gd,gh,gmin).getTime()+90*60000);
  if(confirmed.length>=MIN_PLAYERS&&new Date()>=gameEnd){
    return confirmed.filter(p=>!p.is_guest).map(p=>p.id);
  }
  if(lastClosedGame) return lastClosedGame.attendance.map(a=>a.player_id);
  return confirmed.filter(p=>!p.is_guest).map(p=>p.id);
}
function shuffle(arr) {
  const a=[...arr];
  for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];}
  return a;
}
function getAvatar(player) { return player?.avatar_color || AVATAR_COLORS[0]; }
function assignTeams(confirmed, sportType="futsal") {
  const n = confirmed.length;
  if (n === 0) return {};
  const cfg = sportConfig(sportType);
  const numTeams = numTeamsFor(n, sportType);
  const teams = Array.from({length: numTeams}, () => []);
  const teamNames = ["A", "B", "C"];
  // Agrupar por posição (guarda-redes primeiro) para distribuir cada posição
  // equilibradamente pelas equipas, em vez de deixar tudo ao acaso.
  const byPosition = {};
  confirmed.forEach(p => {
    const pos = p.position || cfg.positions[0];
    (byPosition[pos] = byPosition[pos] || []).push(p);
  });
  const positionOrder = [cfg.gkPosition, ...Object.keys(byPosition).filter(pos => pos !== cfg.gkPosition)];
  positionOrder.forEach(pos => {
    if (!byPosition[pos]) return;
    shuffle(byPosition[pos]).forEach(p => {
      const minLen = Math.min(...teams.map(t => t.length));
      const candidates = teams.map((t,i) => ({t,i})).filter(({t}) => t.length === minLen);
      const chosen = candidates[Math.floor(Math.random() * candidates.length)];
      chosen.t.push(p);
    });
  });
  const result = {};
  teams.forEach((team, ti) => {
    team.slice(0, cfg.teamSize).forEach(p => { result[p.id] = teamNames[ti]; });
    team.slice(cfg.teamSize).forEach(p => { result[p.id] = "SUB"; });
  });
  return result;
}

const Icon = ({name,size=18}) => {
  const icons = {
    check:   <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12"/></svg>,
    x:       <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>,
    plus:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>,
    clock:   <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>,
    logout:  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>,
    shield:  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>,
    trash:   <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h6v2"/></svg>,
    people:  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>,
    key:     <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="7.5" cy="15.5" r="5.5"/><path d="M21 2l-9.6 9.6"/><path d="M15.5 7.5l3 3L22 7l-3-3"/></svg>,
    eye:     <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>,
    eyeoff:  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><line x1="1" y1="1" x2="23" y2="23"/></svg>,
    guest:   <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><line x1="19" y1="8" x2="19" y2="14"/><line x1="22" y1="11" x2="16" y2="11"/></svg>,
    pin:     <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>,
    edit:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>,
    cal:     <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>,
    euro:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 10h12M4 14h12M19.5 9a6.5 6.5 0 1 0 0 6"/></svg>,
    left:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="15 18 9 12 15 6"/></svg>,
    right:   <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="9 18 15 12 9 6"/></svg>,
    warn:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>,
    star:    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg>,
    chat:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>,
    user:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>,
    trophy:  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2z"/></svg>,
    send:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/></svg>,
    share:   <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>,
    copy:    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>,
  };
  return icons[name]||null;
};

// Redimensiona e comprime a foto no browser antes de guardar — sem isto, uma
// foto de telemóvel (vários MB) ia parar em texto puro a players.avatar_url,
// e essa coluna é lida sempre que se carregam os jogadores do grupo.
function resizeImageToDataUrl(file, maxSize=256, quality=0.82) {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader();
    reader.onerror=reject;
    reader.onload=()=>{
      const img=new Image();
      img.onerror=reject;
      img.onload=()=>{
        const side=Math.min(img.width,img.height);
        const sx=(img.width-side)/2, sy=(img.height-side)/2;
        const size=Math.min(maxSize,side);
        const canvas=document.createElement("canvas");
        canvas.width=size; canvas.height=size;
        const ctx=canvas.getContext("2d");
        ctx.drawImage(img,sx,sy,side,side,0,0,size,size);
        resolve(canvas.toDataURL("image/jpeg",quality));
      };
      img.src=reader.result;
    };
    reader.readAsDataURL(file);
  });
}

function Avatar({player={}, size=32, style={}}) {
  const color = getAvatar(player);
  if(player?.avatar_url) return (
    <img src={player.avatar_url} alt={player.name} style={{width:size,height:size,borderRadius:"50%",objectFit:"cover",flexShrink:0,border:`2px solid ${color||"#1ea851"}`,...style}}/>
  );
  return (
    <div style={{width:size,height:size,borderRadius:"50%",background:color||"#1ea851",display:"flex",alignItems:"center",justifyContent:"center",fontSize:size*0.4,fontWeight:800,color:"white",flexShrink:0,...style}}>
      {player?.name?.[0]||"?"}
    </div>
  );
}

// ── APP ──────────────────────────────────────────────────────────────────────
export default function App() {
  const [players, setPlayers]         = useState([]);
  // A reatribuição de equipas (reassignAllTeams) partia sempre da variável
  // "players" capturada no início de cada função — e como o React só aplica
  // setPlayers no próximo render, essa variável já estava desatualizada
  // mesmo em relação à PRÓPRIA atualização otimista feita linhas acima, e
  // ainda mais se chegasse entretanto uma atualização de outra pessoa por
  // tempo real. playersRef é atualizado de forma síncrona, ao mesmo tempo
  // que o estado, e usa-se este (não "players") sempre que se calcula a
  // lista a passar a reassignAllTeams.
  const playersRef = useRef([]);
  // Atualizações sem "refresh": a app fica aberta dias no telemóvel com a
  // versão antiga. Ao voltar à app (e de 30 em 30 min) vemos se o site já tem
  // outra versão; ao voltar, recarrega sozinha; com a app em uso, mostra um aviso.
  const [haVersaoNova,setHaVersaoNova]=useState(false);
  useEffect(()=>{
    const atual=document.querySelector('script[type="module"][src*="/assets/"]')?.getAttribute("src");
    if(!atual) return;
    let aVer=false, aplicarAoMudar=false, recarregou=false;
    const onControlo=()=>{ if(aplicarAoMudar&&!recarregou){ recarregou=true; location.reload(); } };
    navigator.serviceWorker?.addEventListener?.("controllerchange",onControlo);
    const verificar=async(aoVoltar)=>{
      if(aVer) return; aVer=true;
      try{
        const html=await (await fetch("/?v="+Date.now(),{cache:"no-store"})).text();
        const m=html.match(/<script[^>]+type="module"[^>]+src="([^"]*\/assets\/[^"]+)"/);
        if(m&&m[1]!==atual){
          // O service worker guarda a versão antiga: pedimos-lhe que vá buscar
          // a nova, e só recarregamos quando ela tomar conta da página
          // (controllerchange). Recarregar logo voltava a dar a versão antiga —
          // era por isso que era preciso fazer "refresh" 5 vezes.
          const reg=await navigator.serviceWorker?.getRegistration?.();
          await reg?.update?.().catch(()=>{});
          if(aoVoltar){ aplicarAoMudar=true; setTimeout(()=>{ if(aplicarAoMudar) location.reload(); },8000); }
          else setHaVersaoNova(true);
        }
      }catch{} finally{ aVer=false; }
    };
    const onVis=()=>{ if(document.visibilityState==="visible") verificar(true); };
    document.addEventListener("visibilitychange",onVis);
    const t=setInterval(()=>verificar(false),30*60*1000);
    return ()=>{ document.removeEventListener("visibilitychange",onVis); clearInterval(t); navigator.serviceWorker?.removeEventListener?.("controllerchange",onControlo); };
  },[]);
  // Links "wa.me/?text=..." (sem número) abriam a app WhatsApp que o telemóvel
  // escolhe — por vezes o WhatsApp Business. Onde o telemóvel tem o menu de
  // partilhar, usamo-lo: a pessoa escolhe o WhatsApp certo ou outra app.
  useEffect(()=>{
    if(typeof navigator==="undefined"||!navigator.share) return;
    const onClick=e=>{
      const a=e.target?.closest?.('a[href^="https://wa.me/?text="]');
      if(!a) return;
      e.preventDefault();
      let texto="";
      try{ texto=new URL(a.href).searchParams.get("text")||""; }catch{}
      navigator.share({text:texto}).catch(err=>{ if(err?.name!=="AbortError") window.open(a.href,"_blank","noopener"); });
    };
    document.addEventListener("click",onClick);
    return ()=>document.removeEventListener("click",onClick);
  },[]);
  const togglePresenceRef = useRef(null);
  const togglePaidRef = useRef(null);
  const avisosPagoRef = useRef({});
  const applyPlayers = (next) => {
    playersRef.current = typeof next==="function" ? next(playersRef.current) : next;
    setPlayers(playersRef.current);
  };
  const [gameInfo, setGameInfo]       = useState({location:"",date:nextWednesday(),time:"22:30",app_name:"Hoje Há Jogo",cost_per_player:3});
  const [history, setHistory]         = useState([]);
  const [debts, setDebts]             = useState([]);
  const [payments, setPayments]       = useState([]);
  const [messages, setMessages]       = useState([]);
  const [mvpVotes, setMvpVotes]       = useState([]);
  const [rentPerGame, setRentPerGame] = useState(DEFAULT_RENT);
  const [currentUser, setCurrentUser] = useState(null);
  const [activeGroupId, setActiveGroupId] = useState(null);
  const [view, setView]               = useState(()=>{
    try{
      const q=new URLSearchParams(window.location.search);
      if(q.get("reset")) return "repor-password";
      if(q.get("vaga")) return "entrar-vaga";
    }catch(e){}
    return "landing";
  });
  // Notificação do fecho da época: ?ver=epoca abre o jornal da época.
  const abrirEpoca = useRef((()=>{ try{ return new URLSearchParams(window.location.search).get("ver")==="epoca"; }catch(e){ return false; } })());
  useEffect(()=>{ if(abrirEpoca.current&&(view==="player"||view==="admin")){ setView("stats"); try{ window.history.replaceState(null,"",window.location.pathname); }catch(e){} } },[view]);
  const [vagaCode]                    = useState(()=>{
    try{ return new URLSearchParams(window.location.search).get("vaga")||""; }catch(e){ return ""; }
  });
  const [resetToken]                  = useState(()=>{
    try{ return new URLSearchParams(window.location.search).get("reset")||""; }catch(e){ return ""; }
  });
  const [myGroups, setMyGroups]       = useState([]);
  const [pendingRequest, setPendingRequest] = useState(null); // {status:'pending'|'rejected', groupName}
  const [mbwayNumber, setMbwayNumber]   = useState("");
  const [treasurerId, setTreasurerId]   = useState(null);
  const [treasurerName, setTreasurerName] = useState("");
  const [maxPlayers, setMaxPlayers]     = useState(12);
  const [guestReleaseMin, setGuestReleaseMin] = useState(1890);
  const [maxWait, setMaxWait] = useState(null);
  // Relógio: refaz o ecrã de 30 em 30 segundos para a contagem decrescente e o
  // prazo dos convidados não dependerem de a base de dados mandar novidades.
  const [,setRelogio] = useState(0);
  useEffect(()=>{ const t=setInterval(()=>setRelogio(x=>x+1),30000); return ()=>clearInterval(t); },[]);
  const [sportType, setSportType]       = useState("futsal");
  const [autoReassignTeams, setAutoReassignTeams] = useState(true);
  const [teamConfig, setTeamConfig] = useState({});
  const [toast, setToast]             = useState(null);
  const [confirmState, setConfirmState] = useState(null);
  const [choiceState, setChoiceState] = useState(null);
  const [adminTab, setAdminTab]       = useState("jogo");
  const [loading, setLoading]         = useState(true);
  const [viewingDate, setViewingDate] = useState(null);
  const [historyGame, setHistoryGame] = useState(null);
  const [attendance, setAttendance]   = useState([]);
  const isViewingHistory = !!viewingDate;
  const effectiveDate = viewingDate || gameInfo.date;

  // O ícone novo (04/10/2026) só chega a quem já tem a app instalada se a
  // pessoa remover e voltar a adicionar — Android e iOS não atualizam o
  // ícone do ecrã principal sozinhos. Isto avisa uma vez, só a quem já tem
  // a app em modo standalone (instalada), nunca a quem a abre só no browser.
  const [showIconNotice, setShowIconNotice] = useState(false);
  useEffect(()=>{
    try{
      const instalada = window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator?.standalone===true;
      if(instalada && !localStorage.getItem("aviso-atualizacao-2026-10b")) setShowIconNotice(true);
    }catch(e){}
  },[]);
  const dismissIconNotice = () => {
    try{ localStorage.setItem("aviso-atualizacao-2026-10b","1"); }catch(e){}
    setShowIconNotice(false);
  };

  // "acao" ({label,fn}) mostra um botão no aviso — usado pelo "Anular", que
  // dá 8 s para desfazer um toque enganado em vez dos 3 s habituais.
  const [primeirosPassos,setPrimeirosPassos]=useState(()=>{ try{ return localStorage.getItem("hhb_primeiros_passos"); }catch(e){ return null; } });
  const showToast = (msg,type="ok",acao=null) => { setToast({msg,type,acao}); setTimeout(()=>setToast(null),acao?8000:3000); };
  useEffect(()=>{
    _confirmImpl = (message,opts={})=>new Promise(resolve=>{
      setConfirmState({message,...opts,resolve});
    });
    return ()=>{ _confirmImpl = (message)=>Promise.resolve(window.confirm(message)); };
  },[]);
  useEffect(()=>{
    _choiceImpl = (message,options)=>new Promise(resolve=>{
      setChoiceState({message,options,resolve});
    });
    return ()=>{ _choiceImpl = (message,options)=>Promise.resolve(window.confirm(message)?options[0].value:null); };
  },[]);
  const groupIdRef = useRef(null);
  const loadPlayersSeqRef = useRef(0);

  const loadPlayers    = useCallback(async(gid)=>{
    if(!gid) return;
    // Várias subscrições em tempo real chamam loadPlayers ao mesmo tempo; como os
    // pedidos podem responder fora de ordem, só o pedido mais recente pode aplicar
    // o resultado — senão uma resposta antiga pode sobrepor um estado mais novo
    // (ex.: reabrir o onboarding depois de já ter sido marcado como visto).
    const seq=++loadPlayersSeqRef.current;
    // Buscar players via player_groups — status é por grupo
    const{data:pg}=await supabase.from("player_groups").select("player_id,status,paid,confirmed_at,team,is_admin,absence_reason").eq("group_id",gid).eq("membership_status","active");
    if(!pg||pg.length===0){ if(seq===loadPlayersSeqRef.current) applyPlayers([]); return; }
    const pids=pg.map(x=>x.player_id);
    const{data:playersData}=await supabase.from("players").select(PLAYER_COLS).in("id",pids).order("id");
    if(!playersData) return;
    // Merge: dados do player + status do grupo
    const merged=playersData.map(p=>{
      const pgRow=pg.find(x=>x.player_id===p.id);
      return {...p, status:pgRow?.status||"out", paid:pgRow?.paid||false, confirmed_at:pgRow?.confirmed_at||null, team:pgRow?.team||null, is_admin:pgRow?.is_admin||false, absence_reason:pgRow?.absence_reason||null};
    });
    if(seq===loadPlayersSeqRef.current) applyPlayers(merged);
  },[]);
  const loadGameInfo   = useCallback(async(gid)=>{ const{data}=await supabase.from("game_info").select("*").eq("group_id",gid).limit(1).maybeSingle(); if(data)setGameInfo(data); },[]);
  const loadHistory    = useCallback(async(gid)=>{ const{data}=await supabase.from("game_history").select("*").eq("group_id",gid).is("season",null).order("date",{ascending:false}); if(data)setHistory(data); },[]);
  const loadDebts      = useCallback(async(gid)=>{ const{data}=await supabase.from("debts").select("*").eq("group_id",gid).order("created_at"); if(data)setDebts(data); },[]);
  const loadPayments   = useCallback(async(gid)=>{ const{data}=await supabase.from("payments").select("*").eq("group_id",gid).order("created_at",{ascending:false}).limit(200); if(data)setPayments(data); },[]);
  const loadMessages   = useCallback(async(gid)=>{ const{data}=await supabase.from("chat_messages").select("*").eq("group_id",gid).order("created_at").limit(100); if(data)setMessages(data); },[]);
  // O voto é secreto: a tabela já não deixa ler a coluna de quem votou. O que
  // volta da leitura normal serve para as contagens (toda a gente vê quantos
  // votos cada um teve) e só os meus votos trazem o voter_id, por uma função
  // do servidor que nunca devolve os dos outros. Juntam-se os dois, sem repetir
  // a minha linha, e o resto da app continua a trabalhar como sempre.
  const loadMvp        = useCallback(async(gid)=>{
    const[anonimos,meus]=await Promise.all([
      supabase.from("mvp_votes").select("id,group_id,game_date,voted_for_id,created_at").eq("group_id",gid),
      supabase.rpc("meus_votos_mvp",{p_group_id:gid}),
    ]);
    const meusVotos=meus?.data||[];
    const meusIds=new Set(meusVotos.map(v=>v.id));
    const outros=(anonimos?.data||[]).filter(v=>!meusIds.has(v.id));
    setMvpVotes([...outros,...meusVotos]);
  },[]);
  const loadAttendance = useCallback(async(gid)=>{ const{data:gEp}=await supabase.from("groups").select("epoca_inicio").eq("id",gid).maybeSingle(); let qA=supabase.from("game_attendance").select("*").eq("group_id",gid); if(gEp?.epoca_inicio) qA=qA.gt("game_date",gEp.epoca_inicio); const{data}=await qA.order("game_date",{ascending:false}); if(data)setAttendance(data); },[]);

  const reloadAll = useCallback(async(gid)=>{
    if(!gid) return;
    groupIdRef.current = gid;
    await Promise.all([loadPlayers(gid),loadGameInfo(gid),loadHistory(gid),loadDebts(gid),loadPayments(gid),loadMessages(gid),loadMvp(gid),loadAttendance(gid)]);
    // Carregar mbway do grupo
    supabase.from("groups").select("mbway_number,max_players,sport_type,auto_reassign_teams,rent_per_game,team_config,guest_release_minutes,max_wait,num_equipas").eq("id",gid).maybeSingle().then(({data})=>{ if(data){ setMaxWait(data.max_wait??null); EQUIPAS_FIXAS=data.num_equipas??null; setMbwayNumber(data.mbway_number||""); setMaxPlayers(data.max_players||12); setGuestReleaseMin(data.guest_release_minutes??1890); setSportType(data.sport_type||"futsal"); setAutoReassignTeams(data.auto_reassign_teams!==false); setRentPerGame(data.rent_per_game??DEFAULT_RENT); setTeamConfig(data.team_config||{}); } });
    supabase.from("game_info").select("treasurer_id,treasurer_name").eq("group_id",gid).maybeSingle().then(({data})=>{ if(data){ setTreasurerId(data.treasurer_id||null); setTreasurerName(data.treasurer_name||""); } });
  },[loadPlayers,loadGameInfo,loadHistory,loadDebts,loadPayments,loadMessages,loadMvp,loadAttendance]);

  // Carregar players inicialmente (sem groupId) para session restore
  useEffect(()=>{
    // O denominador de tudo o resto: quantas pessoas chegaram cá. Marcado uma
    // vez por visita — recarregar a página não é uma pessoa nova.
    // Só conta quem não tem sessão guardada. Antes contava também cada jogador
    // que abria a app para dizer VOU, e nos dias de jogo o número subia com
    // os membros do grupo — parecia tráfego novo que não convertia.
    try {
      if(!sessionStorage.getItem("hhj_ja_chegou")&&!localStorage.getItem("hhb_session")){
        sessionStorage.setItem("hhj_ja_chegou","1");
        marcarPasso("chegou");
      }
    } catch(e) { /* janela privada: não vale a pena insistir */ }
    (async()=>{
      setLoading(true);
      let handled = false;
      // Link de reposição de password: fica neste ecrã e não deixa o restauro
      // de sessão levar a pessoa para outro lado.
      if(resetToken){ setLoading(false); return; }
      // Esperar que a sessão persistida (se existir) seja restaurada antes de
      // fazer qualquer pedido — caso contrário a primeira leitura pode ainda ir
      // sem identidade e ser bloqueada pelas regras de acesso da base de dados.
      await supabase.auth.getSession();
      try{
        // Verificar se há código de convite no URL (?code=XXX)
        const urlParams = new URLSearchParams(window.location.search);
        const urlCode = urlParams.get("code");
        if(urlCode){
          window.history.replaceState({}, "", window.location.pathname);
          localStorage.setItem("hhb_url_code", urlCode);
        }

        // Session restore — lê groupId da sessão e carrega tudo
        const saved = JSON.parse(localStorage.getItem("hhb_session")||"null");
        if(saved?.playerId && saved?.groupId){
          const gid = Number(saved.groupId);
          const{data:grpCheck}=await supabase.from("groups").select("id").eq("id",gid).maybeSingle();
          if(grpCheck){
            await reloadAll(gid);
            setActiveGroupId(gid);
            const{data:playerData}=await supabase.from("players").select(PLAYER_COLS).eq("id",saved.playerId).maybeSingle();
            if(playerData){
              setCurrentUser(playerData);
              linkOneSignal(playerData.id, gid);
              if(localStorage.getItem("hhb_url_code")){
                setView("entrar-convite");
              } else {
                // Admin é por grupo (player_groups.is_admin) — players.is_admin
                // é um campo global que não reflete sempre o grupo certo para
                // quem pertence a mais do que um.
                const{data:pgSelf}=await supabase.from("player_groups").select("is_admin").eq("player_id",saved.playerId).eq("group_id",gid).maybeSingle();
                setView(pgSelf?.is_admin?"admin":"player");
              }
              handled = true;
              return;
            }
          }
          localStorage.removeItem("hhb_session");
        } else if(saved?.playerId){
          const{data:pgRaw}=await supabase.from("player_groups").select("group_id,is_admin,membership_status").eq("player_id",saved.playerId);
          const{data:playerData}=await supabase.from("players").select(PLAYER_COLS).eq("id",saved.playerId).maybeSingle();
          const activeRows=(pgRaw||[]).filter(x=>x.membership_status==="active");
          // Só um grupo: entra logo nele. Antes passava sempre por "Os meus
          // grupos", e quem acabava de ser aceite tinha de tocar no único
          // grupo que tem.
          if(activeRows.length===1&&playerData&&!localStorage.getItem("hhb_url_code")){
            const gid=Number(activeRows[0].group_id);
            await reloadAll(gid);
            setActiveGroupId(gid);
            setCurrentUser(playerData);
            linkOneSignal(playerData.id, gid);
            localStorage.setItem("hhb_session",JSON.stringify({playerId:playerData.id,groupId:gid}));
            setView(activeRows[0].is_admin?"admin":"player");
            handled = true;
            return;
          }
          if(activeRows.length>0&&playerData){
            const gids=activeRows.map(x=>Number(x.group_id));
            const{data:gData}=await supabase.from("groups").select("id,name,location,time").in("id",gids);
            const enriched=activeRows.map(x=>({...x,group_id:Number(x.group_id),groups:gData?.find(g=>Number(g.id)===Number(x.group_id))||{id:Number(x.group_id),name:"Grupo "+x.group_id,location:"",time:""}}));
            setCurrentUser(playerData);
            linkOneSignal(playerData.id);
            if(localStorage.getItem("hhb_url_code")){
              setView("entrar-convite");
            } else {
              setMyGroups(enriched);
              setView("meus-grupos");
            }
            handled = true;
            return;
          }
          if(playerData&&!localStorage.getItem("hhb_url_code")){
            const flagRow=(pgRaw||[]).find(x=>x.membership_status==="pending")||(pgRaw||[]).find(x=>x.membership_status==="rejected");
            if(flagRow){
              const{data:gInfo}=await supabase.from("groups").select("name").eq("id",flagRow.group_id).maybeSingle();
              setCurrentUser(playerData);
              linkOneSignal(playerData.id);
              setPendingRequest({status:flagRow.membership_status, groupName:gInfo?.name||null});
              setView("pedido-pendente");
              handled = true;
              return;
            }
          }
          localStorage.removeItem("hhb_session");
        }
      } catch(e){ console.error("Session restore error:",e); localStorage.removeItem("hhb_session"); }
      finally{ setLoading(false); }
      if(!handled){
        try{
          const{data:{session}}=await supabase.auth.getSession();
          // Só uma sessão realmente vinda do Google pode passar pela ponte do
          // Google. O login por username/password também cria uma sessão
          // Supabase (com um email interno sintético) e, se fosse enviada para
          // aqui, seria tratada como uma conta Google nova — criando um jogador
          // fantasma chamado a partir desse email interno.
          const isGoogleSession = session?.user?.app_metadata?.provider==="google"
            || (session?.user?.app_metadata?.providers||[]).includes("google");
          if(session?.access_token && isGoogleSession){
            const gres=await callGoogleAuth(session.access_token);
            // Mantemos a sessão Google — já é uma sessão real e verificada,
            // usada pela base de dados para saber quem está a pedir os dados.
            const p=gres?.player||null;
            if(p){
              setCurrentUser(p);
              localStorage.setItem("hhb_session",JSON.stringify({playerId:p.id,groupId:p.group_id||null}));
              if(localStorage.getItem("hhb_url_code")){
                setView("entrar-convite");
              } else if(p.group_id){
                await reloadAll(p.group_id);
                setActiveGroupId(p.group_id);
                linkOneSignal(p.id, p.group_id);
                const{data:pgSelf}=await supabase.from("player_groups").select("is_admin").eq("player_id",p.id).eq("group_id",p.group_id).maybeSingle();
                setView(pgSelf?.is_admin?"admin":"player");
              } else {
                const{data:pgRaw}=await supabase.from("player_groups").select("group_id,is_admin,membership_status").eq("player_id",p.id);
                const activeRows=(pgRaw||[]).filter(x=>x.membership_status==="active");
                const flagRow=(pgRaw||[]).find(x=>x.membership_status==="pending")||(pgRaw||[]).find(x=>x.membership_status==="rejected");
                if(activeRows.length>0){
                  const gids=activeRows.map(x=>Number(x.group_id));
                  const{data:gData}=await supabase.from("groups").select("id,name,location,time").in("id",gids);
                  const enriched=activeRows.map(x=>({...x,group_id:Number(x.group_id),groups:gData?.find(g=>Number(g.id)===Number(x.group_id))||{id:Number(x.group_id),name:"Grupo "+x.group_id,location:"",time:""}}));
                  setMyGroups(enriched);
                  linkOneSignal(p.id);
                  setView("meus-grupos");
                } else if(flagRow){
                  const{data:gInfo}=await supabase.from("groups").select("name").eq("id",flagRow.group_id).maybeSingle();
                  linkOneSignal(p.id);
                  setPendingRequest({status:flagRow.membership_status, groupName:gInfo?.name||null});
                  setView("pedido-pendente");
                } else {
                  // Mesmo caso do login normal: conta feita, grupo nenhum. A
                  // página inicial não diz o que falta, o ecrã do código diz.
                  setView("entrar-convite");
                  showToast("Conta criada com o Google! Só falta o código do teu grupo.");
                }
              }
              handled=true;
            } else if(gres?.error){
              showToast(gres.error,"err");
            }
          }
        }catch(e){ console.error("Google auth bridge error:",e); }
      }
      if(!handled){
        if(localStorage.getItem("hhb_url_code")){
          setView("entrar-convite");
        } else {
          setView("landing");
        }
      }
    })();

    const safetyTimer=setTimeout(()=>setLoading(false),8000);
    // Rede de segurança — os canais realtime abaixo já tratam da atualização em tempo
    // real; isto é só para o caso (raro) de o WebSocket cair sem reconectar sozinho.
    const pollTimer=setInterval(()=>{
      if(groupIdRef.current){
        loadPlayers(groupIdRef.current);
        supabase.from("game_info").select("treasurer_id,treasurer_name").eq("group_id",groupIdRef.current).maybeSingle().then(({data})=>{ if(data){ setTreasurerId(data.treasurer_id||null); setTreasurerName(data.treasurer_name||""); } });
      }
    },30000);
    const subs=[
      supabase.channel("players_ch").on("postgres_changes",{event:"*",schema:"public",table:"players"},()=>{ if(groupIdRef.current) loadPlayers(groupIdRef.current); }).subscribe(),
      supabase.channel("gameinfo_ch").on("postgres_changes",{event:"*",schema:"public",table:"game_info"},()=>{ if(groupIdRef.current) loadGameInfo(groupIdRef.current); }).subscribe(),
      supabase.channel("history_ch").on("postgres_changes",{event:"*",schema:"public",table:"game_history"},()=>{ if(groupIdRef.current) loadHistory(groupIdRef.current); }).subscribe(),
      supabase.channel("debts_ch").on("postgres_changes",{event:"*",schema:"public",table:"debts"},()=>{ if(groupIdRef.current) loadDebts(groupIdRef.current); }).subscribe(),
      supabase.channel("payments_ch").on("postgres_changes",{event:"*",schema:"public",table:"payments"},()=>{ if(groupIdRef.current) loadPayments(groupIdRef.current); }).subscribe(),
      supabase.channel("chat_ch").on("postgres_changes",{event:"*",schema:"public",table:"chat_messages"},()=>{ if(groupIdRef.current) loadMessages(groupIdRef.current); }).subscribe(),
      supabase.channel("mvp_ch").on("postgres_changes",{event:"*",schema:"public",table:"mvp_votes"},()=>{ if(groupIdRef.current) loadMvp(groupIdRef.current); }).subscribe(),
      supabase.channel("pg_ch").on("postgres_changes",{event:"*",schema:"public",table:"player_groups"},()=>{ if(groupIdRef.current) loadPlayers(groupIdRef.current); }).subscribe(),
      supabase.channel("gameinfo_treasurer_ch").on("postgres_changes",{event:"UPDATE",schema:"public",table:"game_info"},()=>{ if(groupIdRef.current) supabase.from("game_info").select("treasurer_id,treasurer_name").eq("group_id",groupIdRef.current).maybeSingle().then(({data})=>{ if(data){ setTreasurerId(data.treasurer_id||null); setTreasurerName(data.treasurer_name||""); } }); }).subscribe(),
      supabase.channel("groups_ch").on("postgres_changes",{event:"UPDATE",schema:"public",table:"groups"},()=>{ if(groupIdRef.current) supabase.from("groups").select("mbway_number,max_players,sport_type,auto_reassign_teams,rent_per_game,guest_release_minutes").eq("id",groupIdRef.current).maybeSingle().then(({data})=>{ if(data){ setMbwayNumber(data.mbway_number||""); setMaxPlayers(data.max_players||12); setGuestReleaseMin(data.guest_release_minutes??1890); setSportType(data.sport_type||"futsal"); setAutoReassignTeams(data.auto_reassign_teams!==false); setRentPerGame(data.rent_per_game??DEFAULT_RENT); } }); }).subscribe(),
    ];
    return()=>{ subs.forEach(s=>supabase.removeChannel(s)); clearTimeout(safetyTimer); clearInterval(pollTimer); };
  },[]);

  useEffect(()=>{ if(!viewingDate){setHistoryGame(null);return;} setHistoryGame(history.find(h=>h.date===viewingDate)||null); },[viewingDate,history]);

  // Fecho automático do jogo — passou a correr no servidor (Edge Function "close-finished-games"
  // agendada via cron), em vez de depender de alguém ter a app aberta na hora certa. A subscrição
  // realtime a "game_info" já existente acima trata de atualizar o ecrã assim que o jogo fecha.

  // Saldo do mealheiro: tudo o que entrou menos o aluguer de cada jogo jogado,
  // mais quem já pagou o jogo desta semana antes de ele fechar — o dinheiro já
  // entrou, só o aluguer é que ainda não se desconta (isso só se sabe ao certo
  // no fecho). Ao fechar o jogo, os "paid" voltam todos a false e o valor já
  // recolhido passa a vir do histórico, por isso não conta a dobrar.
  const piggybank = history.reduce((s,g)=>s+(Number(g.collected)||0)-(g.players_count>0?Number(rentPerGame):0),0)
    + players.filter(p=>p.status==="in"&&p.paid).length*(gameInfo.cost_per_player||COST);

  const members   = players.filter(p=>!p.is_guest);
  const guests    = players.filter(p=>p.is_guest);
  const confirmed = sortedConfirmed(players);
  // Por ordem de chegada (confirmed_at) — a posição na fila é informação
  // real ("és o 2º da espera"), não podia ficar por ordem de id da BD.
  const waiting   = players.filter(p=>p.status==="wait").sort((a,b)=>a.confirmed_at-b.confirmed_at);
  // "out" e "nao_vou" são coisas diferentes: o primeiro é quem ainda não
  // respondeu, o segundo é quem respondeu que não vai. Até aqui eram o mesmo
  // valor, e por isso a lista de "sem resposta" incluía gente que já tinha
  // dito que não ia — e que continuava a ser chateada para responder.
  const notYet    = members.filter(p=>p.status==="out");
  const naoVao    = members.filter(p=>p.status==="nao_vou");
  const spotsLeft = Math.max(0,maxPlayers-confirmed.length);
  const cdStr     = countdown(gameInfo.date,gameInfo.time);
  // O último jogo fechado, só enquanto durar a janela de 12h para votar MVP.
  //
  // O players_count>0 não é um detalhe: pagar uma dívida grava uma linha no
  // histórico só para registar o dinheiro, com zero jogadores e a data do
  // PRÓXIMO jogo. Sem este filtro, essa linha passava a ser "o último jogo",
  // já com mais de 12h à frente no calendário — e a votação do MVP do jogo a
  // sério fechava no instante em que alguém acertava contas.
  const lastClosedGame = (()=>{
    const fechados=history.filter(h=>h.closed_at&&h.players_count>0).sort((a,b)=>new Date(b.closed_at)-new Date(a.closed_at));
    const ultimo=fechados[0];
    if(!ultimo||Date.now()-new Date(ultimo.closed_at).getTime()>=12*3600*1000) return null;
    return {date:ultimo.date,closedAt:ultimo.closed_at,attendance:attendance.filter(a=>a.game_date===ultimo.date)};
  })();


  // Função auxiliar para carregar grupos de um player (só membros ativos —
  // pedidos pendentes/recusados não contam como grupos "reais")
  const loadMyGroups = async(playerId)=>{
    const{data:pgRaw}=await supabase.from("player_groups").select("group_id,is_admin").eq("player_id",playerId).eq("membership_status","active");
    if(!pgRaw||pgRaw.length===0) return [];
    const gids=pgRaw.map(x=>Number(x.group_id));
    const{data:gData}=await supabase.from("groups").select("id,name,location,time").in("id",gids);
    return pgRaw.map(x=>({...x,group_id:Number(x.group_id),groups:gData?.find(g=>Number(g.id)===Number(x.group_id))||{id:Number(x.group_id),name:"Grupo "+x.group_id,location:"",time:""}}));
  };

  const handleLogin = async(identifier,password,groupId=null)=>{
    const clean=identifier.trim().toLowerCase();
    // Entrar pelo número de telemóvel é tratado dentro da auth-login. Estava
    // aqui, a perguntar o número à tabela players a partir do browser, e essa
    // leitura é recusada a quem ainda não tem sessão: voltava sempre vazia, por
    // isso o login por telemóvel nunca funcionou — apesar de o ecrã do admin o
    // prometer a quem cria as contas.
    const result = await callLogin(clean, password, groupId);
    const p=result?.player||null;
    if(!p) return false;
    await establishSession(result.session);
    setCurrentUser(p);
    const groups = await loadMyGroups(p.id);
    if(groups.length>1){
      setMyGroups(groups);
      setView("meus-grupos");
      localStorage.setItem("hhb_session",JSON.stringify({playerId:p.id,groupId:null}));
      linkOneSignal(p.id);
    } else if(groups.length===1){
      const gid=groups[0].group_id;
      localStorage.setItem("hhb_session",JSON.stringify({playerId:p.id,groupId:gid}));
      linkOneSignal(p.id, gid);
      setActiveGroupId(gid);
      await reloadAll(gid);
      // Admin é por grupo (player_groups.is_admin), não um estado global da
      // conta (players.is_admin) — alguém pode ser admin num grupo e simples
      // jogador noutro. groups[0].is_admin já vem certo de loadMyGroups.
      setView(groups[0].is_admin?"admin":"player");
    } else {
      // Sem grupos ativos — pode ter um pedido pendente/recusado a mostrar
      const{data:pgAll}=await supabase.from("player_groups").select("group_id,membership_status").eq("player_id",p.id);
      const flagRow=(pgAll||[]).find(x=>x.membership_status==="pending")||(pgAll||[]).find(x=>x.membership_status==="rejected");
      localStorage.setItem("hhb_session",JSON.stringify({playerId:p.id}));
      linkOneSignal(p.id);
      if(flagRow){
        const{data:gInfo}=await supabase.from("groups").select("name").eq("id",flagRow.group_id).maybeSingle();
        setPendingRequest({status:flagRow.membership_status, groupName:gInfo?.name||null});
        setView("pedido-pendente");
      } else {
        // Conta sem grupo nenhum. Ia parar à página inicial, que para quem já
        // tem sessão é um beco: nada ali explica o que falta fazer. Vai para o
        // ecrã do código de convite, que é o passo que falta — e que também dá
        // para criar um grupo de raiz.
        setView("entrar-convite");
      }
    }
    return true;
  };

  // Quem acabou de criar o jogo entra logo, sem recarregar a página. Antes
  // a app fechava e abria de novo (cerca de 3 s) só para ler do zero o que
  // já tinha na mão: a conta e o grupo acabados de criar.
  const entrarDepoisDeCriar = async(player,gid)=>{
    setCurrentUser({...player,is_admin:true,group_id:gid});
    linkOneSignal(player.id, gid);
    setPrimeirosPassos(String(gid));
    setActiveGroupId(gid);
    await reloadAll(gid);
    setView("admin");
  };

  const handleLogout  = ()=>{ localStorage.removeItem("hhb_session"); supabase.auth.signOut(); setCurrentUser(null); setActiveGroupId(null); setView("landing"); setViewingDate(null); };
  const switchAccount = ()=>{ localStorage.removeItem("hhb_session"); supabase.auth.signOut(); setCurrentUser(null); setActiveGroupId(null); setView("landing"); setViewingDate(null); };

  const handleMudarGrupo = async()=>{
    if(!currentUser) return;
    const groups = await loadMyGroups(currentUser.id);
    if(groups.length>0){ setMyGroups(groups); setView("meus-grupos"); }
    else setView("entrar-convite");
  };

  const leaveGroup = async(groupId)=>{
    if(!currentUser) return;
    const{error}=await supabase.from("player_groups").delete().eq("player_id",currentUser.id).eq("group_id",groupId);
    if(error){ showToast("Não foi possível sair do grupo","err"); return; }
    // Se estava confirmado, o lugar fica livre para quem está em espera.
    await supabase.rpc("promote_waitlist",{p_group_id:groupId});
    const groups = await loadMyGroups(currentUser.id);
    setMyGroups(groups);
    showToast("Saíste do grupo ✓");
    if(groups.length===0) handleLogout();
  };

  const deleteGroup = async(groupId)=>{
    // Primeiro pela função do servidor (apagar_grupo): confirma que é o admin
    // e apaga tudo de uma vez. Do lado da app, as regras da base de dados não
    // deixam desligar os outros jogadores do grupo (players.group_id), e o
    // grupo ficava a meio — sem membros mas por apagar (teste de 08/11).
    // Se a função ainda não existir, segue o caminho antigo, abaixo.
    const{error:erroRpc}=await supabase.rpc("apagar_grupo",{p_group_id:groupId});
    if(!erroRpc){
      const restantes=await loadMyGroups(currentUser.id);
      setMyGroups(restantes);
      showToast("Grupo apagado ✓");
      if(restantes.length===0) handleLogout();
      return;
    }
    if(erroRpc.code!=="PGRST202"&&!/apagar_grupo/.test(erroRpc.message||"")){ showToast("Não foi possível apagar o grupo","err"); return; }
    // A ordem importa: as regras da base de dados só deixam ver (e por isso
    // apagar) os dados de um grupo a quem ainda é membro. Antes tirava-se
    // primeiro o admin do grupo e todos os deletes seguintes apanhavam 0
    // linhas em silêncio — ficavam jogo, dívidas, chat e o próprio grupo
    // órfãos. Agora apaga-se tudo enquanto ainda é admin, e só no fim se
    // desfazem as ligações dos jogadores e o grupo.
    for(const t of ["game_info","game_history","debts","chat_messages","mvp_votes","game_attendance","payments","season_stats","treasurer_balances","bug_reports"])
      await supabase.from(t).delete().eq("group_id",groupId);
    await supabase.from("players").delete().eq("group_id",groupId).eq("is_guest",true);
    // Limpar a referência ao grupo nos jogadores antes de apagar o grupo,
    // para não violar a chave estrangeira players.group_id -> groups.id
    await supabase.from("players").update({group_id:null}).eq("group_id",groupId);
    await supabase.from("player_groups").delete().eq("group_id",groupId);
    const{error}=await supabase.from("groups").delete().eq("id",groupId);
    const groups = await loadMyGroups(currentUser.id);
    setMyGroups(groups);
    showToast(error?"O grupo saiu da tua lista, mas não foi possível apagá-lo por completo":"Grupo apagado ✓",error?"err":undefined);
    if(groups.length===0) handleLogout();
  };

  const selectGroup = async(groupId)=>{
    const gid = Number(groupId);
    localStorage.setItem("hhb_session",JSON.stringify({playerId:Number(currentUser?.id),groupId:gid}));
    setActiveGroupId(gid);
    linkOneSignal(Number(currentUser?.id), gid);
    await reloadAll(gid);
    // Verificar se é admin neste grupo
    const{data:pg}=await supabase.from("player_groups").select("is_admin").eq("player_id",currentUser.id).eq("group_id",gid).maybeSingle();
    setView(pg?.is_admin?"admin":"player");
  };

  // Só o admin do grupo mexe nas equipas. Do lado do servidor isto já está
  // garantido (o set_player_teams exige is_admin, e há um trigger no
  // player_groups), mas não vale a pena chegar a tentar: um jogador a
  // confirmar presença não pode disparar um sorteio que o servidor recusa.
  const souAdminDoGrupo = () => {
    if(!currentUser) return false;
    const eu=players.find(p=>p.id===currentUser.id);
    return !!(eu ? eu.is_admin : currentUser.is_admin);
  };
  // Enquanto ninguém sorteou não há equipas para manter em dia — e criá-las
  // por trás das costas fazia desaparecer o botão "REVELAR EQUIPAS" antes de
  // alguém lhe tocar.
  const haEquipasSorteadas = () => players.some(p=>!!p.team);
  const podeAjustarEquipas = () => autoReassignTeams&&souAdminDoGrupo()&&haEquipasSorteadas();

  // Só há um caminho que baralha as equipas todas: o admin carregar em
  // "REVELAR EQUIPAS" ou "Sortear novamente" — é isso que "forcado" quer dizer.
  //
  // Tudo o resto (alguém confirmar presença, sair, mudar de posição) apenas
  // encaixa quem ficou sem equipa na que tiver menos gente, sem tocar em quem
  // já lá estava. Antes qualquer destas coisas re-sorteava tudo, e bastava um
  // jogador confirmar presença para o trabalho do admin desaparecer sem aviso.
  const reassignAllTeams = async(updatedPlayers, {forcado=false}={}) => {
    const newConfirmed=updatedPlayers.filter(pl=>pl.status==="in");
    let teamMap;

    if(!forcado){
      teamMap={};
      const contagem={};
      // "SUB" (suplente) é uma equipa como as outras para efeitos de quem já
      // está colocado — é o que o sorteio dá a quem sobra e o que o admin
      // escolhe quando manda alguém para suplente. Só não conta para o
      // equilíbrio das equipas que jogam.
      newConfirmed.forEach(pl=>{
        if(!pl.team) return;
        teamMap[pl.id]=pl.team;
        if(pl.team!=="SUB") contagem[pl.team]=(contagem[pl.team]||0)+1;
      });
      const equipas=Object.keys(contagem).length?Object.keys(contagem).sort():["A","B"];
      equipas.forEach(t=>{ if(contagem[t]===undefined) contagem[t]=0; });
      const lotacao=sportConfig(sportType).teamSize;
      newConfirmed.filter(pl=>!teamMap[pl.id]).forEach(pl=>{
        const menor=equipas.reduce((a,b)=>contagem[a]<=contagem[b]?a:b);
        // Se as equipas já estão cheias, quem chega fica suplente em vez de
        // fazer um 7 contra 6.
        if(contagem[menor]>=lotacao){ teamMap[pl.id]="SUB"; return; }
        teamMap[pl.id]=menor; contagem[menor]++;
      });
    } else {
      teamMap=assignTeams(newConfirmed,sportType);
    }

    const finalPlayers=updatedPlayers.map(pl=>({...pl,team:teamMap[pl.id]||null}));
    applyPlayers(finalPlayers);
    // Um único pedido em vez de um por jogador: antes, confirmar presença num
    // grupo de 12 gerava 12 escritas em sequência e 12 eventos em tempo real,
    // e cada evento fazia todos os telemóveis ligados recarregarem tudo.
    if(activeGroupId){
      const{error}=await supabase.rpc("set_player_teams",{gid:activeGroupId,assignments:finalPlayers.map(pl=>({player_id:pl.id,team:teamMap[pl.id]||null}))});
      if(error){ console.error("Erro ao guardar equipas:",error.message); showToast("Não foi possível guardar as equipas","err"); }
    }
    return finalPlayers;
  };

  const movePlayerToTeam = async(playerId, newTeam) => {
    const antes=players;
    applyPlayers(prev=>prev.map(p=>p.id===playerId?{...p,team:newTeam}:p));
    const{error}=await supabase.from("player_groups").update({team:newTeam}).eq("player_id",playerId).eq("group_id",activeGroupId);
    // Sem isto a troca aparecia no ecrã mesmo quando a base de dados a
    // recusava, e só desaparecia no recarregamento seguinte — foi assim que
    // pareceu que "as equipas não gravam".
    if(error){ applyPlayers(antes); showToast("Não foi possível mover o jogador","err"); }
  };

  // Quando alguém sai e liberta um lugar, ninguém ia automaticamente buscar
  // quem estava à espera — ficava lá parado até tocar duas vezes (a primeira
  // tirava-o de vez da lista, em vez de o fazer entrar). Isto corre a seguir
  // a qualquer mudança que possa ter aberto vaga, e passa para dentro, por
  // ordem de chegada, quantos couberem.
  // Corre do lado do servidor (função promote_waitlist) porque quem sai não é
  // necessariamente admin, e mudar a presença de OUTRO jogador é uma ação só
  // de admin — sem isto, a promoção era bloqueada em silêncio sempre que um
  // jogador normal (não admin) libertava o lugar.
  // Devolve os nomes de quem entrou. "silencioso" deixa o aviso para quem
  // chamou: o NÃO VOU junta-o ao seu próprio aviso, senão o "X entrou!"
  // aparecia por cima e levava consigo o botão Anular.
  const promoverFilaEspera = async(gid, silencioso=false) => {
    if(!gid) return [];
    const{data,error}=await supabase.rpc("promote_waitlist",{p_group_id:gid});
    if(error||!data?.length) return [];
    const nomes=data.map(p=>p.player_name).filter(Boolean);
    if(nomes.length&&!silencioso) showToast(`${nomes.join(", ")} ${nomes.length>1?"entraram":"entrou"}! Havia vaga 🎉`);
    return nomes;
  };

  // O "destino" é opcional. O jogador diz explicitamente o que quer ("in" ou
  // "nao_vou") pelos dois botões; o admin continua a carregar num botão só,
  // que alterna entre dentro e fora como sempre fez.
  // Um único sítio que mantém "payments" igual ao booleano "paid" do jogo
  // desta semana — qualquer caminho que mude esse booleano tem de passar por
  // aqui, senão o mealheiro detalhado diz uma coisa e o saldo diz outra.
  const syncPagamentoJogo = async(playerId,playerName,pago)=>{
    if(pago) await supabase.from("payments").insert({group_id:activeGroupId||null,debtor_id:playerId,debtor_name:playerName,payer_id:playerId,payer_name:playerName,amount:gameInfo.cost_per_player||COST,status:"pago",game_date:gameInfo.date});
    else await supabase.from("payments").delete().eq("group_id",activeGroupId).eq("payer_id",playerId).eq("game_date",gameInfo.date);
  };
  const togglePresence = async(playerId,destino=null,motivo=null)=>{
    const p=players.find(pl=>pl.id===playerId); if(!p) return;
    let ns,na;
    const querJogar = destino ? destino==="in" : (p.status!=="in"&&p.status!=="wait");
    // "out": o admin repõe o jogador em "sem resposta" — nem vai, nem não vai.
    // Antes só dava para o pôr em "não vou", que é uma resposta que ele não deu.
    if(destino==="out"){ns="out";na=null;}
    else if(!querJogar){ns="nao_vou";na=null;}
    else if(confirmed.length<maxPlayers){ns="in";na=Date.now();}
    else if(!p.is_guest&&p.status!=="in"&&confirmed.some(c=>c.is_guest)&&!guestRelease(gameInfo,guestReleaseMin).passou){
      // Só antes da hora dos convidados: depois dela, o convidado que já está
      // dentro fica com o lugar e o jogador vai para a lista de espera.
      // Jogo cheio e há convidados dentro: o jogador habitual tem prioridade.
      // Sai o convidado que entrou mais tarde (mantém a hora de entrada, por
      // isso na espera continua a respeitar a ordem dos convidados).
      const{data:cedidos,error:errPrio}=await supabase.rpc("entrar_com_prioridade",{p_group_id:activeGroupId,p_player_id:playerId});
      if(errPrio){ showToast("Não foi possível confirmar a presença","err"); return; }
      ns="in";na=Date.now();
      const cedido=cedidos?.[0];
      if(cedido){
        applyPlayers(prev=>prev.map(pl=>pl.id===cedido.guest_id?{...pl,status:"wait",paid:false}:pl));
        showToast(`Entraste! O convidado ${cedido.guest_name} passou para a lista de espera`,"warn");
      }
    }
    else{
      // Lista de espera com limite (definido por grupo): quando também está
      // cheia, não entra ninguém mais.
      const emEspera=players.filter(pl=>pl.status==="wait"&&pl.id!==playerId).length;
      if(maxWait!=null&&p.status!=="wait"&&emEspera>=maxWait){ showToast(`Jogo cheio! A lista de espera também está completa (${maxWait} lugares). Volta a tentar mais tarde: pode abrir uma vaga.`,"err"); return; }
      ns="wait";na=Date.now();showToast("Jogo cheio! ⏳ Ficaste na lista de espera","warn");
    }
    // "Lesionado" é só um motivo do "não vou" deste jogo — não um estado à
    // parte. Qualquer outra transição limpa o motivo, para não sobreviver
    // para o jogo seguinte por engano.
    const reason = ns==="nao_vou" ? motivo : null;
    // O ecrã muda já, antes de se falar com o servidor. Sem isto, carregar em
    // "confirmar presença" não dava sinal nenhum até a resposta voltar — e
    // ainda menos quando havia equipas para resortear a seguir, que é outra
    // ida ao servidor por cima desta. Ficava a parecer que o toque não tinha
    // sido registado, e havia quem carregasse outra vez.
    //
    // É o mesmo que o pagamento e o mover jogador já faziam. Se o servidor
    // recusar, volta-se atrás e diz-se porquê, em vez de ficar um ecrã a
    // mostrar uma coisa que não chegou a ser gravada.
    if(ns==="in") marcarPasso("confirmou_presenca");
    // Quem muda a própria presença não mexe no "pago". A base de dados só
    // deixa o admin ou o tesoureiro mudar pagamentos, e mandar paid:false aqui
    // fazia o NÃO VOU de quem já tinha pago falhar sempre. O dinheiro que a
    // pessoa deu continua registado e conta no mealheiro ao fechar o jogo.
    // Só quando o admin muda a presença de outra pessoa é que o pagamento é
    // limpo — e ele confirma isso antes.
    const limpaPago=Number(playerId)!==Number(currentUser?.id);
    const mudanca={status:ns,confirmed_at:na,absence_reason:reason,...(limpaPago?{paid:false}:{})};
    const antes=players;
    applyPlayers(prev=>prev.map(pl=>pl.id===playerId?{...pl,...mudanca}:pl));
    const{error}=await supabase.from("player_groups").update(mudanca).eq("player_id",playerId).eq("group_id",activeGroupId);
    if(error){
      applyPlayers(antes);
      showToast("Não foi possível atualizar a presença","err");
      return;
    }
    if(limpaPago&&p.paid) await syncPagamentoJogo(playerId,p.name,false);
    if(podeAjustarEquipas()) await reassignAllTeams(playersRef.current.map(pl=>pl.id===playerId?{...pl,...mudanca}:pl));
    if(ns==="out"){
      // Se estava dentro, o lugar ficou livre: entra o primeiro da espera.
      const nomes=p.status==="in"?await promoverFilaEspera(activeGroupId,true):[];
      const extra=nomes.length?` · ${nomes.join(", ")} ${nomes.length>1?"entraram":"entrou"} da espera`:"";
      showToast(`${p.name}: sem resposta`+extra);
      return;
    }
    if(ns==="nao_vou"){
      // Já estava no "não vou" e só juntou o motivo (lesão): não há nada para anular.
      if(p.status==="nao_vou"){ showToast("🤕 Lesão registada"); return; }
      const antesDoToque={status:p.status,paid:p.paid};
      const nomes=await promoverFilaEspera(activeGroupId,true);
      const base=Number(playerId)===Number(currentUser?.id)?"Marcaste que não vais":`${p.name}: não vai`;
      const extra=nomes.length?` · ${nomes.join(", ")} ${nomes.length>1?"entraram":"entrou"} da espera`:"";
      showToast(base+extra,"warn",{label:"Anular",fn:()=>desfazerNaoVou(playerId,antesDoToque)});
    }
  };
  // O Anular corre segundos depois do toque, e o togglePresence guardado nesse
  // aviso via a lista de jogadores de ANTES do NÃO VOU (contava a própria
  // pessoa como dentro e podia pô-la em espera com lugar livre). Estes refs
  // apontam sempre para a versão desta renderização, com o estado de agora.
  togglePresenceRef.current=togglePresence;
  // Desfaz um NÃO VOU tocado por engano. Quem estava dentro ou em espera volta
  // a pedir lugar (com as regras de agora: prioridade sobre convidados, ou
  // espera se o lugar já foi ocupado); quem ainda não tinha respondido volta a
  // "sem resposta". Se foi o admin a tocar, o "pago" que o NÃO VOU limpou volta.
  const desfazerNaoVou=async(playerId,antes)=>{
    if(antes.status==="in"||antes.status==="wait"){
      await togglePresenceRef.current(playerId,"in");
    } else {
      const{error}=await supabase.from("player_groups").update({status:"out",confirmed_at:null,absence_reason:null}).eq("player_id",playerId).eq("group_id",activeGroupId);
      if(error){ showToast("Não foi possível anular","err"); return; }
      applyPlayers(prev=>prev.map(pl=>pl.id===playerId?{...pl,status:"out",confirmed_at:null,absence_reason:null}:pl));
      showToast("Anulado ✓");
    }
    if(antes.paid&&Number(playerId)!==Number(currentUser?.id)) await togglePaidRef.current?.(playerId,true);
  };
  // Troca manual entre um jogador em espera e um que está dentro — escolhida
  // pelo admin, não pela ordem de chegada. Pedido depois de um caso real: um
  // convidado tinha ficado com o lugar antes de um membro do grupo responder,
  // e a fila de espera só promove por ordem, não dá para escolher quem entra.
  const swapPresence = async(waitId,inId) => {
    const waitP=players.find(p=>p.id===waitId), inP=players.find(p=>p.id===inId);
    if(!waitP||!inP||waitP.status!=="wait"||inP.status!=="in") return;
    const agora=Date.now();
    // Tem de ser sequencial, não Promise.all: há um gatilho na base de dados
    // que impede o grupo de passar do limite e devolve "wait" em silêncio
    // (sem erro nenhum) a quem tentar entrar acima da capacidade. Se as duas
    // trocas corressem em paralelo, a promoção podia ser avaliada antes de a
    // saída ter sido gravada — o gatilho ainda via o lugar ocupado e recusava
    // a entrada, deixando a pessoa escolhida presa na espera.
    const{error:errSaida}=await supabase.from("player_groups").update({status:"wait",confirmed_at:agora,paid:false}).eq("player_id",inId).eq("group_id",activeGroupId);
    if(errSaida){ showToast("Não foi possível trocar os lugares","err"); return; }
    const{data:entrou,error:errEntrada}=await supabase.from("player_groups").update({status:"in",confirmed_at:agora,paid:false}).eq("player_id",waitId).eq("group_id",activeGroupId).select("status").single();
    if(errEntrada||entrou?.status!=="in"){
      // A entrada não pegou (ex: entretanto já não havia vaga por outro
      // motivo) — desfaz a saída para não ficar um lugar vazio à toa.
      await supabase.from("player_groups").update({status:"in",confirmed_at:inP.confirmed_at,paid:inP.paid}).eq("player_id",inId).eq("group_id",activeGroupId);
      showToast(`Não foi possível trocar — ${waitP.name} não conseguiu entrar. Nada mudou.`,"err");
      return;
    }
    if(inP.paid) await syncPagamentoJogo(inId,inP.name,false);
    if(waitP.paid) await syncPagamentoJogo(waitId,waitP.name,false);
    const depois=playersRef.current.map(pl=>{
      if(pl.id===waitId) return {...pl,status:"in",confirmed_at:agora,paid:false};
      if(pl.id===inId) return {...pl,status:"wait",confirmed_at:agora,paid:false};
      return pl;
    });
    applyPlayers(depois);
    if(podeAjustarEquipas()) await reassignAllTeams(depois);
    showToast(`${waitP.name} entrou, ${inP.name} ficou em espera 🔁`);
  };
  const addGuest = async(guestName,invitedById,position="polivalente")=>{
    if(!guestName.trim()) return;
    const inviter=players.find(p=>p.id===invitedById);
    if(!inviter) return;
    const gid=activeGroupId||null;
    const isFull = confirmed.length>=maxPlayers;
    if(isFull&&maxWait!=null&&players.filter(pl=>pl.status==="wait").length>=maxWait){ showToast(`Jogo cheio! A lista de espera também está completa (${maxWait} lugares).`,"err"); return; }
    // Convidados ficam sempre em espera até ao prazo; só depois entram (se houver vaga).
    const guestStatus = (isFull||!guestRelease(gameInfo,guestReleaseMin).passou) ? "wait" : "in";
    const{data:inserted,error}=await supabase.from("players").insert({name:guestName.trim(),is_admin:false,password:null,paid:false,status:guestStatus,is_guest:true,invited_by:inviter.name,invited_by_id:invitedById,confirmed_at:Date.now(),group_id:gid,position:position}).select(PLAYER_COLS).single();
    if(error||!inserted){ showToast("Não foi possível adicionar o convidado","err"); return; }
    const{error:errLigacao}=await supabase.from("player_groups").insert({player_id:inserted.id,group_id:gid,is_admin:false,status:guestStatus,paid:false,confirmed_at:Date.now()});
    if(errLigacao){
      // Sem a ligação ao grupo o convidado ficava invisível para sempre.
      await supabase.from("players").delete().eq("id",inserted.id);
      showToast("Não foi possível adicionar o convidado","err");
      return;
    }
    if(!isFull&&podeAjustarEquipas()) await reassignAllTeams([...playersRef.current,inserted]);
    showToast(isFull?`${guestName} na lista de espera ⏳`:`${guestName} adicionado! 🎉`);
  };
  const removeGuest    = async(id)=>{ const era=players.find(p=>p.id===id); const{error:errRem}=await supabase.from("player_groups").delete().eq("player_id",id); if(errRem){ showToast("Não foi possível remover o convidado","err"); return; } await supabase.from("players").delete().eq("id",id); applyPlayers(prev=>prev.filter(p=>p.id!==id)); if(podeAjustarEquipas()) await reassignAllTeams(playersRef.current); if(era?.status==="in") await promoverFilaEspera(activeGroupId); showToast("Convidado removido"); };
  togglePaidRef.current=(...a)=>togglePaid(...a);
  const togglePaid     = async(id,forcar=null)=>{
    const p=playersRef.current.find(pl=>pl.id===id)||players.find(pl=>pl.id===id);
    if(!p) return;
    const novoPago=forcar===null?!p.paid:forcar;
    applyPlayers(prev=>prev.map(pl=>pl.id===id?{...pl,paid:novoPago}:pl));
    const{error}=await supabase.from("player_groups").update({paid:novoPago}).eq("player_id",id).eq("group_id",activeGroupId);
    if(error){
      applyPlayers(prev=>prev.map(pl=>pl.id===id?{...pl,paid:p.paid}:pl));
      showToast("Não foi possível atualizar o pagamento","err");
      return;
    }
    await syncPagamentoJogo(id,p.name,novoPago);
    // Aviso ao jogador de que o pagamento do jogo foi registado (convidados não
    // têm conta). Sai uns
    // segundos depois para o "Anular" o poder cancelar.
    clearTimeout(avisosPagoRef.current[id]);
    if(novoPago&&!p.is_guest){
      avisosPagoRef.current[id]=setTimeout(()=>{
        supabase.functions.invoke("send-notification",{body:{group_id:activeGroupId,player_ids:[id],url:"https://hojehajogo.pt",title:"✅ Pagamento registado",message:"O teu pagamento do jogo foi registado. Obrigado!"}}).catch(()=>{});
      },8000);
    }
    showToast(novoPago?`${p.name}: pago ✓`:`${p.name}: pagamento retirado`,"ok",{label:"Anular",fn:()=>togglePaid(id,!novoPago)});
  };
  const removePlayer   = async(id)=>{ const era=players.find(p=>p.id===id); applyPlayers(prev=>prev.filter(p=>p.id!==id)); await supabase.from("player_groups").delete().eq("player_id",id).eq("group_id",activeGroupId); if(podeAjustarEquipas()) await reassignAllTeams(playersRef.current); if(era?.status==="in") await promoverFilaEspera(activeGroupId); showToast("Jogador removido"); };
  // Devolve a password que ficou guardada (para o admin a poder copiar), ou
  // null se falhou. Antes não devolvia nada e não olhava sequer para o erro.
  const changePassword = async(id,pw)=>{
    const limpa=limparPassword(pw);
    if(limpa.length<4){ showToast("A password tem de ter pelo menos 4 caracteres","err"); return null; }
    const hashed=await hashPassword(limpa);
    const{error}=await supabase.from("players").update({password:hashed}).eq("id",id);
    if(error){
      // A base de dados recusa isto quando a conta também é usada num grupo que
      // não administras. A conta é a mesma pessoa em todo o lado: a password
      // dela abre também aquilo que ela tem fora do teu grupo.
      const contaPartilhada=/noutro grupo/i.test(error.message||"");
      showToast(contaPartilhada
        ? "Esta conta também é usada noutro grupo. Só o próprio jogador pode mudar a password."
        : "Não foi possível definir a password","err");
      return null;
    }
    return limpa;
  };
  const addPlayer      = async(name,username,password,phone)=>{
    if(!name.trim()||!username.trim()||!password.trim()) return;
    const color=AVATAR_COLORS[Math.floor(Math.random()*AVATAR_COLORS.length)];
    const cleanUsername=normalizeUsername(username);
    const gid=activeGroupId||null;
    const result=await callRegister({name:name.trim(),username:cleanUsername,phone:phone?.trim()||null,password:password.trim(),avatar_color:color,group_id:gid});
    if(result?.error){showToast(result.error,"err");return;}
    if(result.player&&gid) await supabase.from("player_groups").upsert({player_id:result.player.id,group_id:gid,is_admin:false},{onConflict:"player_id,group_id"});
    showToast(`${name} adicionado! 🎉`);
  };
  const updateGameInfo = async(patch)=>{
    const antes=gameInfo;
    setGameInfo(prev=>({...prev,...patch}));
    const{error}=await supabase.from("game_info").update(patch).eq("id",gameInfo.id);
    if(error){ setGameInfo(antes); showToast("Não foi possível guardar o jogo","err"); return; }
    // Notificação automática se a data mudou
    if(patch.date&&patch.date!==gameInfo.date){
      const dateStr=new Date(patch.date).toLocaleDateString("pt-PT",{weekday:"long",day:"numeric",month:"long"});
      sendPushNotification("⚽ Novo jogo marcado!",`Jogo marcado para ${dateStr} às ${patch.time||gameInfo.time}. Confirma presença!`);
    }
    showToast("Jogo atualizado ✓");
  };
  const updateProfile  = async(id,newName,newPassword,newColor,newPhone)=>{
    const updates={};
    if(newName?.trim()) updates.name=newName.trim();
    if(newColor) updates.avatar_color=newColor;
    if(newPhone!==undefined) updates.phone=newPhone?.trim()||null;
    if(limparPassword(newPassword)) updates.password=await hashPassword(limparPassword(newPassword));
    if(Object.keys(updates).length===0) return;
    const localUpdates={...updates}; delete localUpdates.password;
    const antes=players;
    if(Object.keys(localUpdates).length>0) applyPlayers(prev=>prev.map(p=>p.id===id?{...p,...localUpdates}:p));
    const{error}=await supabase.from("players").update(updates).eq("id",id);
    if(error){ applyPlayers(antes); showToast("Não foi possível atualizar o perfil","err"); return; }
    showToast("Perfil atualizado ✓");
  };
  const markOnboardingSeen = async(id)=>{
    applyPlayers(prev=>prev.map(p=>p.id===id?{...p,onboarding_seen:true}:p));
    await supabase.from("players").update({onboarding_seen:true}).eq("id",id);
  };
  const updatePosition = async(id,pos)=>{
    const{error}=await supabase.from("players").update({position:pos}).eq("id",id);
    if(error){ showToast("Não foi possível mudar a posição","err"); return; }
    if(podeAjustarEquipas()) await reassignAllTeams(playersRef.current.map(p=>p.id===id?{...p,position:pos}:p));
    showToast("Posição atualizada ✓");
  };
  // playerIds (opcional): só estas pessoas recebem, em vez do grupo todo. É o
  // caso do aviso de MVP — só interessa a quem confirmou presença no jogo.
  const sendPushNotification = async(title,message,playerIds=null)=>{
    try{
      const body={title,message,url:"https://hojehajogo.pt",group_id:activeGroupId};
      if(playerIds&&playerIds.length>0) body.player_ids=playerIds;
      const{error}=await supabase.functions.invoke("send-notification",{body});
      if(error) throw error;
      return true;
    }catch(e){ console.error("Erro ao enviar notificação:",e); return false; }
  };
  // "depoisDe": a data do jogo que está a fechar. Fechar um jogo antes da hora
  // (ex: sexta fechado no domingo antes) marcava o seguinte para uma data
  // ANTERIOR ao próprio jogo, porque contava a partir de hoje.
  const getNextGameDate = (gameDays=[3], depoisDe=null)=>{
    const days=gameDays.map(Number).sort((a,b)=>a-b);
    const hoje=new Date();
    const doJogo=depoisDe?new Date(`${depoisDe}T12:00:00`):null;
    const now=doJogo&&!isNaN(doJogo)&&doJogo>hoje?doJogo:hoje;
    for(let i=1;i<=14;i++){
      const d=new Date(now); d.setDate(now.getDate()+i);
      if(days.includes(d.getDay())) return toDateStr(d);
    }
    const fb=new Date(now); fb.setDate(now.getDate()+7);
    return toDateStr(fb);
  };
  // Trinco: dois toques seguidos em "Fechar jogo" corriam o fecho duas vezes em
  // paralelo (a verificação abaixo só vê o histórico, que é gravado no fim) e
  // duplicavam presenças, dívidas e histórico — aconteceu a 02/12.
  const fechoEmCurso = useRef(false);
  const resetGame = async(...args)=>{
    if(fechoEmCurso.current) return;
    fechoEmCurso.current=true;
    try{ return await resetGameInner(...args); } finally{ fechoEmCurso.current=false; }
  };
  const resetGameInner = async(winnerTeam, isAuto=false)=>{
    const gid=activeGroupId||groupIdRef.current||null;
    if(!gid){ showToast("Erro: grupo não identificado","err"); return; }
    // Quem fecha o jogo é sempre o servidor (close-finished-games): é a mesma
    // lógica do fecho automático, num só sítio. Antes havia uma cópia aqui que
    // divergiu e, com dois toques, fechava o jogo duas vezes (02/12).
    const{data,error}=await supabase.functions.invoke("close-finished-games",{body:{group_id:gid,winner_team:winnerTeam||null}});
    if(error||data?.error){ showToast(data?.error||"Não foi possível fechar o jogo. Tenta outra vez.","err"); return; }
    if(data?.resultado==="cedo"){ showToast("O próximo jogo ainda não chegou: não há nada para fechar.","warn"); await reloadAll(gid); return; }
    if(data?.resultado==="ja_fechado"){ if(!isAuto) showToast("Este jogo já foi fechado.","warn"); await reloadAll(gid); return; }
    if(data?.resultado==="sem_jogo"){ showToast("Menos de 4 confirmados: não conta como jogo. A lista recomeçou para a próxima data.","warn"); await reloadAll(gid); return; }
    showToast(isAuto?"Jogo fechado automaticamente ✓":"Jogo fechado ✓");
    await reloadAll(gid);
  };

  // Repõe toda a gente em "sem resposta" — e só isso. Pedido do Luís depois de
  // uma quarta sem jogo: os confirmados ficavam na lista para a semana
  // seguinte, e a única forma de limpar era fechar o jogo, que o registava
  // como jogado. Não muda a data, não mexe em pagamentos, não regista nada e
  // não manda avisos. Os convidados saem, porque um convidado só existe na
  // lista como lugar pedido: não tem como ficar "sem resposta".
  // novaData: quando a lista recomeça porque a data mudou, os pagamentos de
  // quem já tinha pago passam para o novo jogo, em vez de ficarem presos a um
  // jogo que não se realizou.
  const reiniciarLista = async(novaData=null)=>{
    const gid=activeGroupId||groupIdRef.current||null;
    if(!gid){ showToast("Erro: grupo não identificado","err"); return; }
    const{data:pgRows}=await supabase.from("player_groups").select("player_id").eq("group_id",gid);
    const pids=(pgRows||[]).map(x=>x.player_id);
    const{data:convs}=pids.length>0?await supabase.from("players").select("id").in("id",pids).eq("is_guest",true):{data:[]};
    const guestIds=(convs||[]).map(p=>p.id);
    if(guestIds.length>0){
      await supabase.from("player_groups").delete().in("player_id",guestIds).eq("group_id",gid);
      await supabase.from("players").delete().in("id",guestIds);
    }
    const{error}=await supabase.from("player_groups").update({status:"out",confirmed_at:null,team:null,absence_reason:null}).eq("group_id",gid);
    if(error){ showToast("Não foi possível reiniciar a lista","err"); return; }
    if(novaData&&novaData!==gameInfo.date)
      await supabase.from("payments").update({game_date:novaData}).eq("group_id",gid).eq("game_date",gameInfo.date).eq("status","pago");
    showToast("Lista reiniciada ✓ Todos sem resposta");
    await reloadAll(gid);
  };
  const addDebt  = async(playerId,playerName,amount,desc)=>{ const{error}=await supabase.from("debts").insert({player_id:playerId,player_name:playerName,amount,description:desc,group_id:activeGroupId||null}); showToast(error?"Não foi possível registar a dívida":"Dívida registada ✓",error?"err":"ok"); };
  // Um duplo toque em "✓ Recebido" numa ligação lenta corria o pagamento
  // duas vezes (somava duas vezes ao jogo e criava dois recebimentos).
  const dividasAPagarRef = useRef(new Set());
  const payDebt  = async(debtId,amountPaid=null)=>{
    if(dividasAPagarRef.current.has(debtId)) return;
    const debt=debts.find(d=>d.id===debtId); if(!debt) return;
    dividasAPagarRef.current.add(debtId);
    try{ await pagarDivida(debt,amountPaid); }
    finally{ dividasAPagarRef.current.delete(debtId); }
  };
  const pagarDivida = async(debt,amountPaid)=>{
    const debtId=debt.id;
    // Arredondado a cêntimos — sem isto, subtrações sucessivas de valores
    // com casas decimais acumulam resíduo de vírgula flutuante (ex:
    // 10.1-3.3 dá 6.799999999999999 em JS) e esse valor ficava gravado.
    const restante=amountPaid===null?0:Math.round((Number(debt.amount)-Number(amountPaid))*100)/100;
    // 2.999 numa dívida de 3€ arredonda para 0 — trata-se como paga, senão
    // ficava uma dívida de 0€ para sempre na lista.
    const full=restante<=0;
    const paidNow=full?Number(debt.amount):Number(amountPaid);
    // A descrição da dívida traz a data do jogo que a originou ("Jogo de
    // AAAA-MM-DD" ou "... — convidado X"). Ao pagar, soma-se ao "recolhido"
    // desse jogo específico em vez de criar uma entrada solta datada do
    // próximo jogo — isso fazia o cartão do jogo original nunca refletir
    // pagamentos feitos depois do fecho (ex: alguém paga 3 dias depois).
    const gameDateMatch=debt.description?.match(/Jogo de (\d{4}-\d{2}-\d{2})/);
    let attached=false, jogoId=null, linhaSoltaId=null;
    if(gameDateMatch){
      const{data:gameRow}=await supabase.from("game_history").select("id,collected").eq("group_id",activeGroupId).eq("date",gameDateMatch[1]).gt("players_count",0).maybeSingle();
      if(gameRow){ await supabase.from("game_history").update({collected:Number(gameRow.collected)+paidNow}).eq("id",gameRow.id); attached=true; jogoId=gameRow.id; }
    }
    if(!attached){ const{data:solta}=await supabase.from("game_history").insert({date:gameInfo.date,players_count:0,collected:paidNow,winner_team:null,mvp_name:null,group_id:activeGroupId||null}).select("id").maybeSingle(); linhaSoltaId=solta?.id||null; }
    // Regista o recebimento em si — sem isto, pagar uma dívida apaga a linha
    // de "debts" e o único rasto que fica é um número a mais no total
    // arrecadado do jogo, sem se saber quem pagou nem quando.
    const{data:pagamento}=await supabase.from("payments").insert({group_id:activeGroupId||null,debtor_id:debt.player_id,debtor_name:debt.player_name,payer_id:debt.player_id,payer_name:debt.player_name,amount:paidNow,status:"pago",game_date:gameDateMatch?gameDateMatch[1]:null}).select("id").maybeSingle();
    // Desfaz um "Recebido": repõe a dívida e tira o dinheiro de onde foi
    // somado (o jogo original ou a linha solta criada para ele).
    // Aviso ao jogador de que o pagamento foi registado. Sai com uns
    // segundos de atraso para o "Anular" do admin o poder cancelar.
    const outras=debts.filter(d=>d.player_id===debt.player_id&&d.id!==debtId).reduce((t,d)=>t+Number(d.amount),0);
    const falta=Math.round(((full?0:restante)+outras)*100)/100;
    const avisoPago=setTimeout(()=>{
      supabase.functions.invoke("send-notification",{body:{group_id:activeGroupId,player_ids:[debt.player_id],url:"https://hojehajogo.pt",
        title:falta>0?"💶 Pagamento recebido":"✅ Já não tens dívidas",
        message:falta>0?"O teu pagamento foi registado. Ainda tens um valor por pagar: vê em Finanças.":"O teu pagamento foi registado. Estás com as contas em dia, obrigado!"}}).catch(()=>{});
    },8000);
    const anularRecebido=async()=>{
      clearTimeout(avisoPago);
      const{data:nova}=await supabase.from("debts").insert({player_id:debt.player_id,player_name:debt.player_name,amount:Number(debt.amount),description:debt.description,group_id:activeGroupId||null}).select().maybeSingle();
      if(!nova){ showToast("Não foi possível anular","err"); return; }
      if(jogoId){ const{data:j}=await supabase.from("game_history").select("collected").eq("id",jogoId).maybeSingle(); if(j) await supabase.from("game_history").update({collected:Math.max(0,Math.round((Number(j.collected)-paidNow)*100)/100)}).eq("id",jogoId); }
      if(linhaSoltaId) await supabase.from("game_history").delete().eq("id",linhaSoltaId);
      if(pagamento?.id) await supabase.from("payments").delete().eq("id",pagamento.id);
      setDebts(prev=>[...prev,nova]);
      showToast("Recebimento anulado — a dívida voltou");
    };
    if(full){ setDebts(prev=>prev.filter(d=>d.id!==debtId)); await supabase.from("debts").delete().eq("id",debtId); showToast(`${debt.player_name}: dívida paga ✓`,"ok",{label:"Anular",fn:anularRecebido}); }
    else{
      setDebts(prev=>prev.map(d=>d.id===debtId?{...d,amount:restante}:d));
      await supabase.from("debts").update({amount:restante}).eq("id",debtId);
      showToast(`Pagamento parcial — restam ${restante}€`);
    }
  };
  const clearAllHistory = async()=>{ await supabase.from("game_history").delete().eq("group_id",activeGroupId); await supabase.from("debts").delete().eq("group_id",activeGroupId); await supabase.from("payments").delete().eq("group_id",activeGroupId); showToast("Histórico e dívidas limpos ✓"); };
  const sendMessage = async(text,playerId,playerName)=>{
    if(!text.trim()) return;
    const msg={id:Date.now(),player_id:playerId,player_name:playerName,message:text.trim(),created_at:new Date().toISOString()};
    setMessages(prev=>[...prev,msg]);
    const{error}=await supabase.from("chat_messages").insert({player_id:playerId,player_name:playerName,message:text.trim(),group_id:activeGroupId||null});
    if(error){ setMessages(prev=>prev.filter(m=>m.id!==msg.id)); showToast("Mensagem não foi enviada — tenta outra vez","err"); }
  };
  const deleteMessage = async(id)=>{
    const antes=messages;
    setMessages(prev=>prev.filter(m=>m.id!==id));
    const{error}=await supabase.from("chat_messages").delete().eq("id",id);
    if(error){ setMessages(antes); showToast("Não foi possível apagar. Tenta outra vez.","err"); }
  };
  const voteForMvp = async(voterId,votedForId,gameDate=gameInfo.date)=>{
    setMvpVotes(prev=>[...prev.filter(v=>!(v.voter_id===voterId&&v.game_date===gameDate)),{id:Date.now(),voter_id:voterId,voted_for_id:votedForId,game_date:gameDate}]);
    const{error}=await supabase.rpc("votar_mvp",{p_group_id:activeGroupId,p_game_date:gameDate,p_voted_for:votedForId});
    if(error){ loadMvp(activeGroupId); showToast("Não foi possível registar o voto","err"); return; }
    showToast("Voto registado ✓");
  };
  // Dava para mudar o voto, mas não para o retirar — quem votasse por engano
  // ficava com ele até ao fim do jogo.
  const removeMvpVote = async(voterId,gameDate=gameInfo.date)=>{
    const antes=mvpVotes;
    setMvpVotes(prev=>prev.filter(v=>!(v.voter_id===voterId&&v.game_date===gameDate)));
    const{error}=await supabase.rpc("retirar_voto_mvp",{p_group_id:activeGroupId,p_game_date:gameDate});
    if(error){ setMvpVotes(antes); showToast("Não foi possível retirar o voto","err"); return; }
    showToast("Voto retirado");
  };

  const liveUser = currentUser ? players.find(p=>p.id===currentUser.id)||currentUser : null;
  const effectiveCost = gameInfo.cost_per_player||COST;
  const shared = {gameInfo:{...gameInfo,guestReleaseMin},cdStr,confirmed,waiting,notYet,naoVao,guests,spotsLeft,members,players,history,piggybank,debts,payments,messages,mvpVotes,attendance,lastClosedGame,viewingDate,setViewingDate,historyGame,isViewingHistory,effectiveDate,effectiveCost,maxPlayers,treasurerId,treasurerName,sportType,autoReassignTeams,rentPerGame,teamConfig};

  if(loading) return (
    <div style={{minHeight:"100vh",background:"#0a0b08",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",gap:16}}>
      <style>{getCss()}</style>
      <div style={{fontSize:48}}>⚽</div>
      <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"white",letterSpacing:2}}>HOJE HÁ JOGO</div>
      <div className="spinner"/>
    </div>
  );

  return (
    <div style={{background:"#0a0b08",minHeight:"100vh"}}>
      <style>{getCss()}</style>
      {showIconNotice&&<IconUpdateNotice onDismiss={dismissIconNotice}/>}
      {toast&&<div className={`toast toast-${toast.type}`} role="status">{toast.msg}{toast.acao&&<button onClick={()=>{ const f=toast.acao.fn; setToast(null); f(); }} className="toast-undo">{toast.acao.label}</button>}</div>}
      {confirmState&&<ConfirmModal message={confirmState.message} danger={confirmState.danger} confirmLabel={confirmState.confirmLabel} cancelLabel={confirmState.cancelLabel} onConfirm={()=>{confirmState.resolve(true);setConfirmState(null);}} onCancel={()=>{confirmState.resolve(false);setConfirmState(null);}}/>}
      {choiceState&&<ChoiceModal message={choiceState.message} options={choiceState.options} onSelect={(v)=>{choiceState.resolve(v);setChoiceState(null);}} onCancel={()=>{choiceState.resolve(null);setChoiceState(null);}}/>}
      {view==="landing"        && <LandingView setView={setView}/>}
      {view==="demo"           && <DemoView setView={setView} showToast={showToast}/>}
      {view==="meus-grupos"    && <MeusGruposView groups={myGroups} onSelect={selectGroup} onLogout={handleLogout} onCriarGrupo={()=>{ setCurrentUser(null); setActiveGroupId(null); setView("criar-grupo"); }} onEntrarCodigo={()=>setView("entrar-convite")} currentUser={currentUser} onLeave={leaveGroup} onDelete={deleteGroup}/>}
      {view==="login"          && <LoginView onLogin={handleLogin} showToast={showToast} setView={setView}/>}
      {view==="criar-grupo"    && <CriarGrupoView setView={setView} showToast={showToast} onLogin={handleLogin} reloadAll={reloadAll} onCriado={entrarDepoisDeCriar}/>}
      {view==="entrar-convite" && <EntrarConviteView setView={setView} showToast={showToast} currentUser={currentUser} onGrupoAdicionado={async()=>{
        if(currentUser){
          const groups=await loadMyGroups(currentUser.id);
          setMyGroups(groups);
          setView("meus-grupos");
        } else setView("landing");
      }} onBack={()=>{
        if(!currentUser) return setView("landing");
        if(activeGroupId) return setView(liveUser?.is_admin?"admin":"player");
        setView("meus-grupos");
      }}/>}
      {view==="entrar-vaga"    && <EntrarVagaView code={vagaCode} setView={setView}/>}
      {view==="repor-password" && <ReporPasswordView token={resetToken} setView={setView} showToast={showToast}/>}
      {view==="pedido-pendente" && <PedidoPendenteView groupName={pendingRequest?.groupName} status={pendingRequest?.status||"pending"} onTryAnother={()=>{ setPendingRequest(null); setView("entrar-convite"); }} onLogout={handleLogout}/>}
      {view==="player"  && liveUser && <PlayerView  {...shared} view={view} player={liveUser} mbwayNumber={mbwayNumber} effectiveCost={gameInfo.cost_per_player||COST} isTreasurer={liveUser.id===treasurerId} treasurerName={treasurerName} showToast={showToast} onToggle={(destino,motivo)=>togglePresence(liveUser.id,destino,motivo)} onAddGuest={(n,pos)=>addGuest(n,liveUser.id,pos)} onRemoveGuest={removeGuest} onUpdateProfile={(name,pw,color,phone)=>updateProfile(liveUser.id,name,pw,color,phone)} onVoteMvp={(vid,gd)=>voteForMvp(liveUser.id,vid,gd)} onRemoveMvpVote={gd=>removeMvpVote(liveUser.id,gd)} onSendMessage={t=>sendMessage(t,liveUser.id,liveUser.name)} onUpdatePosition={pos=>updatePosition(liveUser.id,pos)} onLogout={switchAccount} setView={setView}/>}
      {view==="admin"   && liveUser && <AdminView   {...shared} view={view} groupId={activeGroupId} currentUser={liveUser} treasurerId={treasurerId} treasurerName={treasurerName} adminTab={adminTab} setAdminTab={setAdminTab} onTogglePaid={togglePaid} onRemovePlayer={removePlayer} onAddPlayer={addPlayer} onChangePassword={changePassword} onResetGame={resetGame} onReiniciarLista={reiniciarLista} onTogglePresence={togglePresence} onSwapPresence={swapPresence} onAddGuest={(n,pos)=>addGuest(n,liveUser.id,pos)} onRemoveGuest={removeGuest} onUpdateGameInfo={updateGameInfo} onUpdatePosition={pos=>updatePosition(liveUser.id,pos)} onUpdateProfile={(name,pw,color,phone)=>updateProfile(liveUser.id,name,pw,color,phone)} onAddDebt={addDebt} onPayDebt={payDebt} onClearHistory={clearAllHistory} onSendPush={sendPushNotification} onReassignTeams={reassignAllTeams} onMovePlayer={movePlayerToTeam} onSendMessage={t=>sendMessage(t,liveUser.id,liveUser.name)} onVoteMvp={(vid,gd)=>voteForMvp(liveUser.id,vid,gd)} onRemoveMvpVote={gd=>removeMvpVote(liveUser.id,gd)} onLogout={switchAccount} showToast={showToast} setView={setView}/>}
      {view==="chat"    && liveUser && <ChatView    {...shared} player={liveUser} onSendMessage={t=>sendMessage(t,liveUser.id,liveUser.name)} onDeleteMessage={deleteMessage} onBack={()=>setView(liveUser.is_admin?"admin":"player")}/>}
      {view==="financas" && liveUser && <><FinancasView {...shared} player={liveUser} isAdmin={!!liveUser.is_admin} onPayDebt={payDebt} onAddDebt={addDebt} onSendPush={sendPushNotification} showToast={showToast} mbwayNumber={mbwayNumber} effectiveCost={gameInfo.cost_per_player||COST} piggybank={piggybank} groupId={activeGroupId} onBack={()=>setView(liveUser.is_admin?"admin":"player")}/><div style={{height:76}}/><BottomNav view="financas" setView={setView} isAdmin={!!liveUser.is_admin} hasDebts={liveUser.is_admin?debts.length>0:debts.some(d=>d.player_id===liveUser.id)} unreadChat={false} showToast={showToast}/></>}
      {view==="stats"   && liveUser && <><StatsView   {...shared} tabInicial={abrirEpoca.current?"epocas":"pessoal"} player={liveUser} onBack={()=>setView(liveUser.is_admin?"admin":"player")} piggybank={piggybank} effectiveCost={gameInfo.cost_per_player||COST} groupId={activeGroupId}/><div style={{height:76}}/><BottomNav view="stats" setView={setView} isAdmin={!!liveUser.is_admin} hasDebts={liveUser.is_admin?debts.length>0:debts.some(d=>d.player_id===liveUser.id)} unreadChat={false} showToast={showToast}/></>}
      {haVersaoNova&&<button onClick={async()=>{ navigator.serviceWorker?.addEventListener?.("controllerchange",()=>location.reload()); const reg=await navigator.serviceWorker?.getRegistration?.(); await reg?.update?.().catch(()=>{}); if(reg?.waiting) reg.waiting.postMessage({type:"SKIP_WAITING"}); setTimeout(()=>location.reload(),6000); }} style={{position:"fixed",top:"calc(env(safe-area-inset-top) + 10px)",left:"50%",transform:"translateX(-50%)",zIndex:300,background:"#d4af37",color:"#0a0b08",border:"none",borderRadius:20,padding:"9px 16px",fontWeight:800,fontSize:13,boxShadow:"0 4px 14px rgba(0,0,0,.5)",cursor:"pointer"}}>✨ Há uma versão nova · Atualizar</button>}
      {view==="novidades" && liveUser && <NovidadesView player={liveUser} groupId={activeGroupId} onBack={()=>setView(liveUser.is_admin?"admin":"player")}/>}
      {view==="profile" && liveUser && <ProfileView {...shared} player={liveUser} activeGroupId={activeGroupId} onUpdateProfile={(name,pw,color,phone)=>updateProfile(liveUser.id,name,pw,color,phone)} onBack={()=>setView(liveUser.is_admin?"admin":"player")} onLogout={handleLogout} onSwitchAccount={switchAccount} onMudarGrupo={handleMudarGrupo} onEntrarCodigo={()=>setView("entrar-convite")} showToast={showToast}/>}
      {view==="admin" && liveUser && activeGroupId && primeirosPassos===String(activeGroupId) && <PrimeirosPassos groupId={activeGroupId} playerId={liveUser.id} gameInfo={gameInfo} showToast={showToast} onDone={async()=>{ try{localStorage.removeItem("hhb_primeiros_passos");}catch(e){} setPrimeirosPassos(null); if(!liveUser.onboarding_seen) await markOnboardingSeen(liveUser.id); await reloadAll(activeGroupId); }}/>}
      {(view==="player"||view==="admin") && liveUser && !liveUser.onboarding_seen && primeirosPassos!==String(activeGroupId) && <OnboardingModal isAdmin={!!liveUser.is_admin} sportType={sportType} onDone={()=>markOnboardingSeen(liveUser.id)}/>}
    </div>
  );
}

// ── AVISO DE ÍCONE NOVO ──────────────────────────────────────────────────────
function IconUpdateNotice({onDismiss}) {
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.78)",zIndex:3000,display:"flex",alignItems:"center",justifyContent:"center",padding:20}} onClick={onDismiss}>
      <div onClick={e=>e.stopPropagation()} style={{width:"100%",maxWidth:340,background:"#0f0f0f",border:"1px solid #262626",borderRadius:16,padding:"26px 22px",boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:14,alignItems:"center",textAlign:"center"}}>
        <div style={{fontSize:40}}>🔄</div>
        <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:22,color:"white",letterSpacing:1}}>NOVA ATUALIZAÇÃO</div>
        <p style={{fontSize:13,color:"#aab3a3",lineHeight:1.5,margin:0,fontFamily:"'DM Sans',sans-serif"}}>
          Há melhorias novas na app, mas o teu telemóvel não as aplica sozinho ao que já tens instalado.
        </p>
        <p style={{fontSize:13,color:"#aab3a3",lineHeight:1.5,margin:0,fontFamily:"'DM Sans',sans-serif"}}>
          Para as teres: <strong style={{color:"white"}}>desinstala a app e instala-a outra vez</strong>. O link é o mesmo, não perdes nada.
        </p>
        <button className="btn-primary" style={{width:"100%",justifyContent:"center",marginTop:6}} onClick={onDismiss}>Entendi</button>
      </div>
    </div>
  );
}

// ── MODAL DE CONFIRMAÇÃO ────────────────────────────────────────────────────────
function ConfirmModal({message, danger=false, confirmLabel, cancelLabel="Cancelar", onConfirm, onCancel}) {
  const safeBtnRef=useRef(null);
  // Só na primeira vez que o modal aparece — onCancel é uma função nova a
  // cada render do componente pai (que acontece muito, por causa do
  // realtime), e se o foco dependesse disso roubava o foco de volta ao
  // botão seguro sempre que algo mudasse em segundo plano.
  useEffect(()=>{ safeBtnRef.current?.focus(); },[]);
  useEffect(()=>{
    const onKey=e=>{ if(e.key==="Escape") onCancel(); };
    window.addEventListener("keydown",onKey);
    return ()=>window.removeEventListener("keydown",onKey);
  },[onCancel]);
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.72)",zIndex:2000,display:"flex",alignItems:"center",justifyContent:"center",padding:20}} onClick={onCancel}>
      <div onClick={e=>e.stopPropagation()} style={{width:"100%",maxWidth:340,background:"#0f0f0f",border:"1px solid #262626",borderRadius:16,padding:"22px 20px",boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:16}}>
        <div style={{fontSize:14,color:"white",lineHeight:1.5,fontFamily:"'DM Sans',sans-serif"}}>{message}</div>
        <div style={{display:"flex",gap:10}}>
          <button ref={danger?safeBtnRef:null} onClick={onCancel} style={{flex:1,padding:"11px",borderRadius:10,border:"1px solid #262626",background:"transparent",color:"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>{cancelLabel}</button>
          <button ref={danger?null:safeBtnRef} onClick={onConfirm} style={{flex:1,padding:"11px",borderRadius:10,border:"none",background:danger?"linear-gradient(135deg,#ef4444,#b91c1c)":"linear-gradient(180deg,#2fd66b,#1ea851)",color:danger?"white":"#04240f",fontWeight:800,fontSize:13,cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>{confirmLabel||"Confirmar"}</button>
        </div>
      </div>
    </div>
  );
}

// Como o ConfirmModal, mas para escolher entre várias opções em vez de um
// simples sim/não (ex: "não vou" — com ou sem motivo de lesão).
function ChoiceModal({message, options, onSelect, onCancel}) {
  const cancelRef=useRef(null);
  // Só na primeira vez — ver nota equivalente no ConfirmModal.
  useEffect(()=>{ cancelRef.current?.focus(); },[]);
  useEffect(()=>{
    const onKey=e=>{ if(e.key==="Escape") onCancel(); };
    window.addEventListener("keydown",onKey);
    return ()=>window.removeEventListener("keydown",onKey);
  },[onCancel]);
  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.72)",zIndex:2000,display:"flex",alignItems:"center",justifyContent:"center",padding:20}} onClick={onCancel}>
      <div onClick={e=>e.stopPropagation()} style={{width:"100%",maxWidth:340,background:"#0f0f0f",border:"1px solid #262626",borderRadius:16,padding:"22px 20px",boxShadow:"0 8px 24px rgba(0,0,0,0.5)",display:"flex",flexDirection:"column",gap:14}}>
        <div style={{fontSize:14,color:"white",lineHeight:1.5,fontFamily:"'DM Sans',sans-serif"}}>{message}</div>
        <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:"60vh",overflowY:"auto"}}>
          {options.map(opt=>(
            <button key={opt.value} onClick={()=>onSelect(opt.value)} style={{padding:"11px",borderRadius:10,border:opt.danger?"none":opt.neutral?"1px solid #262626":"2px solid #3a2020",background:opt.danger?"linear-gradient(135deg,#ef4444,#b91c1c)":"#141414",color:opt.danger?"white":opt.neutral?"white":"#d6a1a1",fontWeight:800,fontSize:13,cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>{opt.label}</button>
          ))}
          <button ref={cancelRef} onClick={onCancel} style={{padding:"11px",borderRadius:10,border:"1px solid #262626",background:"transparent",color:"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>Cancelar</button>
        </div>
      </div>
    </div>
  );
}

// ── PRIMEIROS PASSOS ─────────────────────────────────────────────────────────
// Logo a seguir a criar o jogo (08/11). O formulário de criação passou a pedir
// só o nome; o que faltava (dia, hora, local, preço, tipo de jogo) e o convite
// vêm aqui, um de cada vez, já dentro da app. Tudo pode ser saltado e mudado
// depois em "Gerir".
const DIAS_SEMANA=[["Seg",1],["Ter",2],["Qua",3],["Qui",4],["Sex",5],["Sáb",6],["Dom",0]];
function proximoDia(diaSemana,hora){
  const agora=new Date(); const d=new Date(agora);
  let diff=(diaSemana-d.getDay()+7)%7;
  const [h,m]=String(hora||"22:30").split(":").map(Number);
  if(diff===0){ const hoje=new Date(agora); hoje.setHours(h||0,m||0,0,0); if(hoje<=agora) diff=7; }
  d.setDate(d.getDate()+diff);
  return toDateStr(d);
}
function PrimeirosPassos({groupId, playerId, gameInfo, showToast, onDone}) {
  const [passo,setPasso]=useState(0);
  // O pedido de notificações só aparece a quem ainda pode responder: nem a
  // quem já aceitou ou bloqueou, nem onde o telemóvel não as tem.
  const podePedirAvisos=estadoNotificacoes()==="default";
  const [aPedirAvisos,setAPedirAvisos]=useState(false);
  const totalPassos=podePedirAvisos?4:3;
  const [dia,setDia]=useState(3);
  const [hora,setHora]=useState(gameInfo?.time||"22:30");
  const [local,setLocal]=useState("");
  const [preco,setPreco]=useState(String(gameInfo?.cost_per_player??3));
  const [tipo,setTipo]=useState("futsal");
  const [grupo,setGrupo]=useState(null);
  const [aGuardar,setAGuardar]=useState(false);
  useEffect(()=>{ supabase.from("groups").select("name,invite_code,sport_type").eq("id",groupId).maybeSingle().then(({data})=>{ if(data){ setGrupo(data); if(data.sport_type) setTipo(data.sport_type); } }); },[groupId]);
  const guardar=async()=>{
    setAGuardar(true);
    const custo=Number(String(preco).replace(",","."))||0;
    const data=proximoDia(dia,hora);
    const sitio=local.trim()||"A definir";
    const r1=gameInfo?.id?await supabase.from("game_info").update({date:data,time:hora,location:sitio,cost_per_player:custo}).eq("id",gameInfo.id):{error:null};
    const r2=await supabase.from("groups").update({time:hora,location:local.trim(),cost_per_player:custo,sport_type:tipo,max_players:sportConfig(tipo).defaultMaxPlayers,game_days:[dia]}).eq("id",groupId);
    setAGuardar(false);
    if(r1.error||r2.error){ showToast("Não foi possível guardar. Podes acertar depois em Gerir.","err"); }
    setPasso(2);
  };
  const chip=(ativo)=>({padding:"10px 12px",borderRadius:10,border:`2px solid ${ativo?"#1ea851":"#262626"}`,background:ativo?"rgba(30,168,81,0.15)":"#141414",color:ativo?"#4ade80":"#a3a897",fontWeight:800,fontSize:14,cursor:"pointer"});
  const titulo={color:"white",fontWeight:800,fontSize:22,lineHeight:1.25,margin:"0 0 6px"};
  const sub={color:"#aab3a3",fontSize:13.5,margin:"0 0 18px",lineHeight:1.5};
  const rotulo={color:"#aab3a3",fontSize:11,fontWeight:700,letterSpacing:0.3,display:"block",margin:"16px 0 8px"};
  const greenBtn={background:"linear-gradient(180deg,#2fd66b,#1ea851)",color:"#04240f",border:"none"};
  const link=grupo?.invite_code?`https://hojehajogo.pt?code=${grupo.invite_code}`:"";
  return (
    <div style={{position:"fixed",inset:0,background:"#0a0b08",zIndex:1000,overflowY:"auto"}}>
      <div style={{maxWidth:440,margin:"0 auto",padding:"20px 20px 40px"}}>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:22}}>
          <span style={{color:"#98a290",fontSize:12,fontWeight:700,letterSpacing:1}}>PASSO {passo+1} DE {totalPassos}</span>
          <button onClick={onDone} style={{background:"none",border:"none",color:"#aab3a3",fontSize:13,fontWeight:700,cursor:"pointer",padding:6}}>Saltar</button>
        </div>
        {passo===0&&<>
          <h2 style={titulo}>Quando jogam?</h2>
          <p style={sub}>O primeiro jogo fica marcado para o próximo dia que escolheres.</p>
          <span style={rotulo}>DIA DA SEMANA</span>
          <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",gap:8}}>
            {DIAS_SEMANA.map(([nome,n])=><button key={n} type="button" onClick={()=>setDia(n)} style={chip(dia===n)}>{nome}</button>)}
          </div>
          <span style={rotulo}>HORA</span>
          <input className="text-input" type="time" value={hora} onChange={e=>setHora(e.target.value)} style={{colorScheme:"dark",marginBottom:24}}/>
          <button className="btn-big" style={greenBtn} onClick={()=>setPasso(1)}>Seguinte →</button>
        </>}
        {passo===1&&<>
          <h2 style={titulo}>Onde e quanto?</h2>
          <p style={sub}>Se ainda não sabes, deixa em branco e acertas depois.</p>
          <span style={rotulo}>LOCAL</span>
          <input className="text-input" value={local} onChange={e=>setLocal(e.target.value)} placeholder="Ex: Pavilhão Municipal"/>
          <span style={rotulo}>QUANTO PAGA CADA UM</span>
          <div style={{display:"grid",gridTemplateColumns:"repeat(5,1fr)",gap:8}}>
            {["0","2","3","4","5"].map(v=><button key={v} type="button" onClick={()=>setPreco(v)} style={chip(String(preco)===v)}>{v==="0"?"Grátis":v+"€"}</button>)}
          </div>
          <span style={rotulo}>QUE JOGO É</span>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:24}}>
            {Object.entries(SPORT_CONFIG).map(([k,c])=><button key={k} type="button" onClick={()=>setTipo(k)} style={chip(tipo===k)}>{c.label}</button>)}
          </div>
          <button className="btn-big" style={greenBtn} disabled={aGuardar} onClick={guardar}>{aGuardar?"A guardar...":"Seguinte →"}</button>
          <button onClick={()=>setPasso(0)} style={{display:"block",margin:"12px auto 0",background:"none",border:"none",color:"#aab3a3",fontSize:13,cursor:"pointer"}}>← Voltar</button>
        </>}
        {passo===2&&<>
          <h2 style={titulo}>Convida a malta</h2>
          <p style={sub}>Manda o convite para o grupo de WhatsApp do jogo. Quem tocar no link entra direto e já pode dizer se vai.</p>
          {grupo?.invite_code?<>
            <BotaoWhatsApp code={grupo.invite_code} groupName={grupo.name} style={{marginBottom:10}}/>
            <button onClick={()=>{navigator.clipboard?.writeText(link).then(()=>showToast("Link copiado ✓"),()=>{});}} style={{width:"100%",padding:"14px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontWeight:700,fontSize:14,cursor:"pointer",marginBottom:24}}>Copiar link do convite</button>
          </>:<p style={{color:"#aab3a3",fontSize:13,marginBottom:24}}>A preparar o convite…</p>}
          <button className="btn-big" style={greenBtn} onClick={()=>podePedirAvisos?setPasso(3):onDone()}>{podePedirAvisos?"Seguinte →":"Feito, ir para o jogo →"}</button>
          <p style={{color:"#98a290",fontSize:12,lineHeight:1.5,marginTop:12,textAlign:"center"}}>O convite fica sempre em "Gerir".</p>
        </>}
        {/* Os dois primeiros organizadores de fora (13/11) criaram o grupo e
            nunca ligaram as notificações: sem telemóvel nem email, não havia
            maneira de os lembrar do jogo. O pedido passa a vir aqui, com o
            motivo dito por palavras, em vez de mais tarde num cartão. */}
        {passo===3&&<>
          <div style={{fontSize:44,marginBottom:10}}>🔔</div>
          <h2 style={titulo}>Queres saber quando alguém confirmar?</h2>
          <p style={sub}>Avisamos-te quando a malta responder e quando o jogo estiver a chegar. Só avisos do teu jogo, nada de publicidade.</p>
          <button className="btn-big" style={greenBtn} disabled={aPedirAvisos} onClick={async()=>{ setAPedirAvisos(true); try{ await pedirPermissaoNotificacoes(playerId,groupId); }catch(e){} marcarPasso(estadoNotificacoes()==="granted"?"avisos_sim":"avisos_nao"); onDone(); }}>{aPedirAvisos?"A ligar...":"🔔 Sim, avisem-me"}</button>
          <button onClick={()=>{ marcarPasso("avisos_nao"); try{ localStorage.setItem(NOTIF_ADIADO_KEY,String(Date.now()+7*UM_DIA)); }catch(e){} onDone(); }} style={{display:"block",margin:"14px auto 0",background:"none",border:"none",color:"#aab3a3",fontSize:13,fontWeight:700,cursor:"pointer",padding:10}}>Agora não</button>
        </>}
      </div>
    </div>
  );
}

// ── ONBOARDING ────────────────────────────────────────────────────────────────
function OnboardingModal({isAdmin, sportType="futsal", onDone}) {
  const cfg=sportConfig(sportType);
  const [step,setStep]=useState(0);
  const slides=[
    {icon:"⚽",title:"Bem-vindo à Hoje Há Jogo!",text:"Em poucos passos mostramos-te o essencial para começares a jogar."},
    {icon:"✅",title:"Confirma presença",text:"Diz se vais ao próximo jogo com um toque. Todo o grupo vê logo quem confirmou e quantas vagas faltam."},
    {icon:"⚖️",title:"Equipas equilibradas",text:`As equipas para ${cfg.label.toLowerCase()} são sorteadas automaticamente por posição, para ficarem justas.`},
    {icon:"💶",title:"Contas sempre em dia",text:"Vês quanto deves e quando pagaste, sem teres de perguntar a ninguém."},
  ];
  if(isAdmin) slides.push(
    // Antes eram 5 destes slides (10 ao todo, com os 4 de base + o final) —
    // mais do que os 3-7 recomendados para não perder gente a meio. Ficam só
    // os dois que fazem falta já no primeiro dia; o resto (MBWay, vaga
    // aberta, configurações) mora todo em "Gerir" e descobre-se lá, quando
    // for preciso.
    {icon:"🔑",title:"Começa por convidar",text:"O convite do teu grupo está no ecrã principal enquanto estiveres sozinho — partilha-o no WhatsApp e quem tocar no link entra direto. Depois fica sempre em \"Gerir\"."},
    {icon:"⚙️",title:"O resto está em \"Gerir\"",text:"Dia e hora do jogo, custo, MBWay, dívidas e vaga aberta para quando faltar alguém — tudo aí, para quando precisares."},
  );
  slides.push({icon:"🚀",title:"Pronto a começar!",text:"Podes rever isto sempre que quiseres. Boa sorte e bons jogos!"});

  const isLast=step===slides.length-1;
  const s=slides[step];

  return (
    <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.72)",zIndex:1000,display:"flex",alignItems:"flex-end",justifyContent:"center"}}>
      <div style={{width:"100%",maxWidth:480,background:"#0f0f0f",borderTop:"1px solid #262626",borderRadius:"20px 20px 0 0",padding:"28px 24px 24px",display:"flex",flexDirection:"column",gap:20,boxShadow:"0 -8px 24px rgba(0,0,0,0.6)"}}>
        <div style={{display:"flex",justifyContent:"flex-end"}}>
          {!isLast && <button onClick={onDone} style={{background:"none",border:"none",color:"#aab3a3",fontSize:13,fontWeight:700,cursor:"pointer"}}>Saltar</button>}
        </div>
        <div style={{textAlign:"center",display:"flex",flexDirection:"column",alignItems:"center",gap:14,minHeight:180}}>
          <div style={{fontSize:56}}>{s.icon}</div>
          <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:"white",letterSpacing:1}}>{s.title}</div>
          <p style={{fontSize:14,color:"#aab3a3",lineHeight:1.5,margin:0,maxWidth:360}}>{s.text}</p>
        </div>
        <div style={{display:"flex",justifyContent:"center",gap:6}}>
          {slides.map((_,i)=><div key={i} style={{width:6,height:6,borderRadius:3,background:i===step?"#d4af37":"#262626",transform:i===step?"scaleX(3)":"scaleX(1)",transformOrigin:"center",transition:"transform 0.2s, background 0.2s"}}/>)}
        </div>
        <button className="btn-primary" style={{justifyContent:"center"}} onClick={()=>isLast?onDone():setStep(s=>s+1)}>
          {isLast?"COMEÇAR":"SEGUINTE"} {!isLast&&<Icon name="right" size={14}/>}
        </button>
      </div>
    </div>
  );
}

// ── PARTILHAR A APP ──────────────────────────────────────────────────────────
// Depois de um jogo, quem jogou é quem melhor recomenda a app a outro grupo de
// amigos. Aparece nos 4 dias a seguir a um jogo em que a pessoa esteve, e some
// de vez (para esse jogo) quando a pessoa partilha ou fecha.
const MENSAGEM_PARTILHA="Olha esta app que usamos para o nosso futebol: cada um diz se vai ou não vai e a lista faz-se sozinha. É grátis 👉 https://hojehajogo.pt";
function PartilharApp({lastClosedGame, userId}) {
  const chave=lastClosedGame?`hhj_partilha_${lastClosedGame.date}`:null;
  const [fechado,setFechado]=useState(()=>{ try{ return !chave||!!localStorage.getItem(chave); }catch(e){ return true; } });
  if(!lastClosedGame||fechado) return null;
  const jogou=(lastClosedGame.attendance||[]).some(a=>Number(a.player_id)===Number(userId));
  const fechoMs=lastClosedGame.closedAt?new Date(lastClosedGame.closedAt).getTime():new Date(`${lastClosedGame.date}T23:59:00`).getTime();
  if(!jogou||isNaN(fechoMs)||Date.now()-fechoMs>4*86400000) return null;
  const fechar=()=>{ try{ localStorage.setItem(chave,"1"); }catch(e){} setFechado(true); };
  return (
    <div style={{background:"#141414",border:"1px solid #2e3324",borderRadius:14,padding:"14px 14px 12px",marginBottom:8,position:"relative"}}>
      <button onClick={fechar} aria-label="Fechar" style={{position:"absolute",top:6,right:6,background:"none",border:"none",color:"#98a290",fontSize:18,cursor:"pointer",padding:6,lineHeight:1}}>×</button>
      <div style={{fontSize:14,fontWeight:800,color:"white",marginBottom:4,paddingRight:24}}>Jogas noutro grupo?</div>
      <div style={{fontSize:12.5,color:"#aab3a3",lineHeight:1.5,marginBottom:12}}>Mostra-lhes a app — assim também deixam de andar a perguntar "quem vai?".</div>
      <a href={`https://wa.me/?text=${encodeURIComponent(MENSAGEM_PARTILHA)}`} target="_blank" rel="noopener noreferrer" onClick={()=>{marcarPasso("partilhou_app");fechar();}}
         style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8,padding:"12px",background:"#25D366",color:"#052e16",borderRadius:12,fontWeight:800,fontSize:14,textDecoration:"none"}}>
        <WhatsAppIcon size={18}/> Mostrar no WhatsApp
      </a>
    </div>
  );
}

// ── DEBT ROW ─────────────────────────────────────────────────────────────────
// Dívida de um convidado: quem o trouxe é quem paga ao grupo, mas é o convidado
// que deve a quem o trouxe. Este botão abre o WhatsApp com a mensagem pronta
// (o convidado não tem conta, por isso é a pessoa que o convidou a enviá-la).
function convidadoDaDivida(descricao){ const m=String(descricao||"").match(/convidado (.+)$/); return m?m[1].trim():null; }
function BotaoPedirConvidado({debt,mbwayNumber=""}) {
  const nome=convidadoDaDivida(debt.description);
  if(!nome) return null;
  const jogo=descDivida(debt.description).replace(/ — convidado.*$/,"").replace(/^Jogo de /,"");
  const texto=`Olá ${nome.split(" ")[0]}! Faltam os ${debt.amount}€ do jogo de ${jogo}.${mbwayNumber?` Podes pagar por MBWay para ${mbwayNumber}.`:""} Obrigado! ⚽`;
  return <a href={`https://wa.me/?text=${encodeURIComponent(texto)}`} target="_blank" rel="noopener noreferrer" style={{display:"inline-flex",alignItems:"center",gap:5,marginTop:6,padding:"8px 12px",minHeight:36,borderRadius:8,background:"#1ea851",color:"#04240f",fontSize:12,fontWeight:800,textDecoration:"none"}}>💬 Pedir ao {nome.split(" ")[0]}</a>;
}

function DebtRow({debt, onPayDebt, mbwayNumber=""}) {
  const [showPartial, setShowPartial] = useState(false);
  const [amount, setAmount] = useState("");
  return (
    <div style={{background:"#1a1410",borderRadius:8,padding:"8px 10px",marginBottom:5,border:"1px solid #92400e"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <span style={{fontSize:12,color:"#aab3a3"}}>{descDivida(debt.description)} · <strong style={{color:"#dc2626"}}>{debt.amount}€</strong></span>
        <div style={{display:"flex",gap:6}}>
          <span style={{fontSize:11,fontWeight:700,color:"#f87171",display:"flex",alignItems:"center",gap:4,whiteSpace:"nowrap"}}>💸 Em dívida</span>
          <button style={{background:"#1ea851",border:"none",borderRadius:8,padding:"8px 12px",fontSize:11,fontWeight:800,color:"#04240f",cursor:"pointer",whiteSpace:"nowrap"}} onClick={()=>onPayDebt(debt.id)}>✓ Recebido</button>
        </div>
      </div>
      {!showPartial
        ? <button onClick={()=>setShowPartial(true)} style={{background:"none",border:"none",color:"#fbbf24",fontSize:11,fontWeight:600,cursor:"pointer",marginTop:2,padding:"6px 0"}}>Pagamento parcial?</button>
        : <div style={{display:"flex",gap:6,marginTop:6}}>
            <input className="text-input" type="number" placeholder="Valor recebido..." value={amount} onChange={e=>setAmount(e.target.value)} style={{fontSize:12,padding:"6px 10px"}}/>
            <button style={{background:"#d97706",border:"none",borderRadius:8,padding:"6px 12px",fontSize:11,fontWeight:800,color:"white",cursor:"pointer",flexShrink:0}} onClick={()=>{if(amount&&Number(amount)>0){onPayDebt(debt.id,Number(amount));setShowPartial(false);setAmount("");}}}>OK</button>
          </div>}
      <BotaoPedirConvidado debt={debt} mbwayNumber={mbwayNumber}/>
    </div>
  );
}

// ── EXPANDABLE RANKING ───────────────────────────────────────────────────────
function ExpandableRanking({ranked=[], mvpCounts={}, totalGames=0, currentPlayer}) {
  const [expandedId, setExpandedId] = useState(null);
  return (
    <div style={{display:"flex",flexDirection:"column",gap:6,marginBottom:14}}>
      {ranked.map((p,i)=>{
        const isOpen=expandedId===p.id, isMe=p.id===currentPlayer?.id;
        const pctBar=ranked[0]?.total_games>0?Math.round(((p.total_games||0)/(ranked[0].total_games||1))*100):0;
        const mvps=mvpCounts[p.name]||0;
        const pPct=totalGames>0?Math.round(((p.total_games||0)/totalGames)*100):0;
        const medal=i===0?"🥇":i===1?"🥈":i===2?"🥉":`${i+1}`;
        return (
          <div key={p.id} style={{background:"#141414",border:isMe?"2px solid #1ea851":"1px solid #262626",borderRadius:12,overflow:"hidden"}}>
            <div style={{display:"flex",alignItems:"center",gap:8,padding:"10px 12px",cursor:"pointer"}} onClick={()=>setExpandedId(isOpen?null:p.id)}>
              <span style={{fontSize:12,fontWeight:800,color:i===0?"#fbbf24":i===1?"#cbd5e1":i===2?"#d97706":"#6b7d70",width:18,flexShrink:0}}>{medal}</span>
              <Avatar player={p} size={28}/>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:13,fontWeight:700,color:"white"}}>{p.name}{isMe?" (tu)":""}</div>
                <div style={{fontSize:10,color:"#8ba593",display:"flex",gap:8,marginTop:2}}>
                  <span>⚽ {p.total_games||0}</span>{mvps>0&&<span>⭐ {mvps}</span>}<span>📈 {pPct}%</span>
                </div>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:6,flexShrink:0}}>
                {(p.current_streak||0)>1&&<span style={{fontSize:10,color:"#f87171",fontWeight:700}}>🔥{p.current_streak}</span>}
                <span style={{fontSize:11,color:"#8ba593"}}>{isOpen?"▲":"▼"}</span>
              </div>
            </div>
            <div style={{height:3,background:"#1a2218",margin:"0 12px 8px 50px",borderRadius:99,overflow:"hidden"}}>
              <div style={{width:`${pctBar}%`,height:"100%",background:"linear-gradient(90deg,#1ea851,#d4af37)",borderRadius:99}}/>
            </div>
            {isOpen&&(
              <div style={{padding:"0 12px 12px 50px",display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
                {[{label:"🔥 Série Atual",value:`${p.current_streak||0} jogos`},{label:"🏆 Melhor Série",value:`${p.best_streak||0} jogos`},{label:"💰 Total Pago",value:`${p.total_paid||0}€`},{label:"🧤 Posição",value:p.position||"Polivalente"},{label:"⭐ MVPs",value:`${mvps} vez${mvps!==1?"es":"ez"}`},{label:"📈 Presença",value:`${pPct}%`}]
                  .map((s,si)=>(
                  <div key={si} style={{background:"#0a1a0a",borderRadius:8,padding:"8px 10px"}}>
                    <div style={{fontSize:10,color:"#aab3a3",marginBottom:2}}>{s.label}</div>
                    <div style={{fontSize:13,fontWeight:800,color:"white"}}>{s.value}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// ── HALL OF FAME MVP ─────────────────────────────────────────────────────────
function HallOfFameMVP({history=[], members=[]}) {
  const allTime={};
  history.forEach(g=>{if(g.mvp_name) allTime[g.mvp_name]=(allTime[g.mvp_name]||0)+1;});
  const ranked=Object.entries(allTime).sort((a,b)=>b[1]-a[1]);
  const lastMvp=history.find(g=>g.mvp_name);
  const thisYear=new Date().getFullYear().toString();
  const yearCounts={};
  history.filter(g=>g.date?.startsWith(thisYear)).forEach(g=>{if(g.mvp_name) yearCounts[g.mvp_name]=(yearCounts[g.mvp_name]||0)+1;});
  const mvpAno=Object.entries(yearCounts).sort((a,b)=>b[1]-a[1])[0];
  if(ranked.length===0) return null;
  return (
    <div style={{marginBottom:14}}>
      <p className="section-label">🏆 HALL OF FAME MVP</p>
      <div style={{display:"flex",gap:8,marginBottom:10}}>
        {lastMvp&&(<div style={{flex:1,background:"rgba(217,119,6,0.15)",borderRadius:12,padding:"10px 12px",border:"1px solid #d97706"}}><div style={{fontSize:10,fontWeight:800,color:"#d97706",letterSpacing:1,marginBottom:4}}>👑 MVP ATUAL</div><div style={{fontSize:14,fontWeight:800,color:"#fbbf24"}}>{lastMvp.mvp_name}</div><div style={{fontSize:10,color:"#fcd34d"}}>{lastMvp.date}</div></div>)}
        {mvpAno&&(<div style={{flex:1,background:"#1e2a3a",borderRadius:12,padding:"10px 12px",border:"1px solid #2563eb"}}><div style={{fontSize:10,fontWeight:800,color:"#60a5fa",letterSpacing:1,marginBottom:4}}>📅 MVP DO ANO</div><div style={{fontSize:14,fontWeight:800,color:"#93c5fd"}}>{mvpAno[0]}</div><div style={{fontSize:10,color:"#60a5fa"}}>{mvpAno[1]} vez{mvpAno[1]!==1?"es":""}</div></div>)}
      </div>
      <div style={{background:"#141414",borderRadius:14,border:"1px solid #262626",overflow:"hidden"}}>
        {ranked.map(([name,count],i)=>{
          const pl=members.find(m=>m.name===name);
          return (
            <div key={name} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 14px",borderBottom:i<ranked.length-1?"1px solid #1a2e1a":"none"}}>
              <span style={{fontSize:14,width:20,flexShrink:0}}>{i===0?"🥇":i===1?"🥈":i===2?"🥉":`${i+1}`}</span>
              {pl?<Avatar player={pl} size={28}/>:<div style={{width:28,height:28,borderRadius:"50%",background:"#1ea851",display:"flex",alignItems:"center",justifyContent:"center",fontSize:12,fontWeight:800,color:"white"}}>{name[0]}</div>}
              <div style={{flex:1}}>
                <div style={{fontSize:13,fontWeight:700,color:"white"}}>{name}</div>
                <div style={{height:4,background:"#141414",borderRadius:99,marginTop:4,overflow:"hidden"}}><div style={{width:`${(count/ranked[0][1])*100}%`,height:"100%",background:"linear-gradient(90deg,#d97706,#fbbf24)",borderRadius:99}}/></div>
              </div>
              <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:22,color:"#d97706",flexShrink:0}}>{count}⭐</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── ROTATING HIGHLIGHTS ──────────────────────────────────────────────────────
function RotatingHighlights({members, history, mvpVotes, confirmed, gameInfo, maxPlayers=15}) {
  const [idx, setIdx] = useState(0);
  const highlights = [];
  // "O último jogo" é o último jogo mesmo: as linhas de dívida paga também
  // vivem no histórico, com zero jogadores, e podem estar à frente de todas as
  // outras porque ficam com a data do próximo jogo.
  const ultimoJogo = history.find(h=>h.players_count>0);
  if(ultimoJogo?.mvp_name) highlights.push({icon:"⭐",text:`${ultimoJogo.mvp_name} foi o MVP do último jogo!`});
  if(ultimoJogo?.winner_team) highlights.push({icon:"🏆",text:`Equipa ${ultimoJogo.winner_team} venceu o último jogo!`});
  const topPlayer=[...members].sort((a,b)=>(b.total_games||0)-(a.total_games||0))[0];

  const faltam=maxPlayers-confirmed.length;
  if(faltam>0&&faltam<=5&&confirmed.length>=8) highlights.push({icon:"🎯",text:`Faltam apenas ${faltam} jogador${faltam!==1?"es":""} para lotação máxima!`});
  const votesHoje=mvpVotes.filter(v=>v.game_date===gameInfo.date);
  if(votesHoje.length>0){const counts={};votesHoje.forEach(v=>{counts[v.voted_for_id]=(counts[v.voted_for_id]||0)+1;});const topId=Object.keys(counts).sort((a,b)=>counts[b]-counts[a])[0];const topMvp=members.find(p=>p.id===Number(topId));if(topMvp) highlights.push({icon:"⭐",text:`${topMvp.name} está a liderar a votação MVP!`});}
  useEffect(()=>{if(highlights.length<=1) return;const t=setInterval(()=>setIdx(i=>(i+1)%highlights.length),4000);return()=>clearInterval(t);},[highlights.length]);
  if(highlights.length===0) return null;
  const h=highlights[idx%highlights.length];
  return (
    <div style={{background:"linear-gradient(135deg,#166534,#15803d)",borderRadius:14,padding:"12px 16px",marginBottom:14,display:"flex",alignItems:"center",gap:12,minHeight:52}}>
      <span style={{fontSize:22,flexShrink:0}}>{h.icon}</span>
      <span style={{fontSize:13,fontWeight:700,color:"white",flex:1}}>{h.text}</span>
      {highlights.length>1&&<div style={{display:"flex",gap:4,flexShrink:0}}>{highlights.map((_,i)=><div key={i} style={{width:6,height:6,borderRadius:"50%",background:i===idx%highlights.length?"white":"rgba(255,255,255,0.3)"}}/>)}</div>}
    </div>
  );
}

// ── GROUP STATUS CARD ────────────────────────────────────────────────────────
function GroupStatusCard({confirmed, notYet, members, players=[], maxPlayers=15}) {
  const grs=confirmed.filter(p=>["GR","Guarda-Redes"].includes((players.find(pl=>pl.id===p.id))?.position));
  const msgs=[];
  // Falta de guarda-redes é mais rara e mais acionável do que "quase
  // completo" — se as duas forem verdade ao mesmo tempo, esta tem de
  // ganhar, ou o aviso de GR nunca chega a aparecer.
  if(grs.length<2&&confirmed.length>=6) msgs.push({icon:"⚠️",text:`Faltam guarda-redes! Só ${grs.length} GR confirmado${grs.length!==1?"s":""}`,color:"#dc2626",bg:"rgba(239,68,68,0.1)"});
  if(confirmed.length>=maxPlayers) msgs.push({icon:"🎉",text:"Jogo completo! Estamos todos!",color:"#1ea851",bg:"rgba(30,168,81,0.1)"});
  else if(confirmed.length>=maxPlayers-3) msgs.push({icon:"🔥",text:(()=>{const f=maxPlayers-confirmed.length;return `Lotação quase completa — só ${f===1?"falta 1 lugar":`faltam ${f} lugares`}!`;})(),color:"#d97706",bg:"rgba(217,119,6,0.1)"});
  if(confirmed.length>=MIN_PLAYERS&&grs.length>=2&&confirmed.length<maxPlayers) msgs.push({icon:"✅",text:"Equipas prontas para jogar!",color:"#1ea851",bg:"rgba(30,168,81,0.1)"});
  // Um grupo novo, ou logo a seguir ao jogo fechar, passa por aqui com 0
  // confirmados — e sem nenhuma mensagem, é o momento em que mais falta um
  // empurrão para ser o primeiro a responder.
  if(confirmed.length===0) msgs.push({icon:"⚽",text:"Ainda ninguém confirmou — sê o primeiro!",color:"#4ade80",bg:"rgba(74,222,128,0.1)"});
  if(notYet.length>0) {} // Removido - já aparece no header

  if(msgs.length===0) return null;
  const m=msgs[0]; // Mostrar só a mais importante
  return (
    <div style={{marginBottom:14}}>
      <div style={{background:m.bg,borderRadius:12,padding:"10px 14px",display:"flex",alignItems:"center",gap:10,border:`1px solid ${m.color}33`}}>
        <span style={{fontSize:18}}>{m.icon}</span>
        <span style={{fontSize:13,fontWeight:700,color:m.color}}>{m.text}</span>
      </div>
    </div>
  );
}

// ── EXPANDABLE LIST ──────────────────────────────────────────────────────────
// Quem convida fica a dever o convidado: no fecho do jogo a dívida dele vai
// para quem o trouxe. Com muitos convidados (um jogo em que quase só havia
// convidados) a conta chegava de surpresa — daí este aviso, mais forte a
// partir do terceiro.
// ── CONVIDADOS: prazo e lista ────────────────────────────────────────────────
function guestRelease(gameInfo,minutos=1890){
  const [y,m,d]=(gameInfo?.date||"").split("-").map(Number);
  const [h,mi]=(gameInfo?.time||"22:30").split(":").map(Number);
  if(!y) return {passou:true,label:"",horas:""};
  const inicio=new Date(y,m-1,d,h,mi);
  const quando=new Date(inicio.getTime()-minutos*60000);
  const dias=["domingo","segunda","terça","quarta","quinta","sexta","sábado"];
  const hh=String(quando.getHours()).padStart(2,"0"), mm=String(quando.getMinutes()).padStart(2,"0");
  const horas=minutos%60===0?`${minutos/60}h`:`${Math.floor(minutos/60)}h${String(minutos%60).padStart(2,"0")}`;
  return {passou:new Date()>=quando,label:`${dias[quando.getDay()]} às ${hh}:${mm}`,horas};
}
function EsperaAte({p,gameInfo}){
  if(!p?.is_guest) return null;
  const r=guestRelease(gameInfo,gameInfo?.guestReleaseMin??1890);
  // A explicação do prazo já está uma vez por cima da lista (NotaEsperaConvidados).
  // Repeti-la em cada linha tornava a lista ilegível com vários convidados.
  const de=p.invited_by?`convidado de ${p.invited_by}`:"convidado";
  if(r.passou) return <span className="guest-sub">{de} · entra se houver vaga</span>;
  return <span className="guest-sub">{de}</span>;
}
function NotaEsperaConvidados({waiting=[],gameInfo}){
  if(!waiting.some(p=>p.is_guest)) return null;
  const r=guestRelease(gameInfo,gameInfo?.guestReleaseMin??1890);
  if(r.passou) return null;
  return <div className="guest-hint" style={{background:"rgba(37,99,235,0.12)",border:"1px solid rgba(37,99,235,0.3)",color:"#93c5fd"}}>⏳ Convidados em espera até {r.horas} antes do jogo ({r.label}). Nessa altura entram por ordem de chegada se houver vaga.</div>;
}
function ListaConvidados({guests=[],gameInfo}){
  const r=guestRelease(gameInfo,gameInfo?.guestReleaseMin??1890);
  const ordenados=[...guests].sort((a,b)=>a.confirmed_at-b.confirmed_at);
  return (
    <div style={{marginTop:12}}>
      <p className="section-label">👤 CONVIDADOS</p>
      <div className="guest-hint" style={{background:"rgba(37,99,235,0.12)",border:"1px solid rgba(37,99,235,0.3)",color:"#93c5fd"}}>
        {r.passou
          ?"O prazo dos convidados já passou: entram logo que houver vaga, por ordem de chegada. Os jogadores da app têm sempre prioridade."
          :`Os convidados ficam em lista de espera até ${r.horas} antes do jogo (${r.label}). Nessa altura entram por ordem de chegada se houver vaga. Os jogadores da app têm prioridade.`}
      </div>
      {ordenados.length===0
        ?<div className="empty-msg">Ainda sem convidados.</div>
        :<div className="player-list">{ordenados.map((g,i)=>(
          <div key={g.id} className="list-row row-guest">
            <span className="list-num">{i+1}</span>
            <div className="av-guest">{g.name[0]}</div>
            <div className="list-info"><span className="list-name">{g.name}</span><span className="guest-sub">de {g.invited_by}</span></div>
            <span className="tag-guest">{g.status==="in"?"✅ dentro":"⏳ em espera"}</span>
          </div>))}</div>}
    </div>
  );
}

function AvisoConvidados({n=0,custo=3}) {
  const forte=n>=3;
  return (
    <div style={{background:forte?"rgba(217,119,6,0.12)":"#141414",border:`1px solid ${forte?"#d97706":"#262626"}`,borderRadius:10,padding:"9px 12px",marginBottom:10,fontSize:12,lineHeight:1.5,color:forte?"#fbbf24":"#a3a897"}}>
      {forte?"⚠️ ":"💡 "}Cada convidado são {custo}€ que ficas a pagar por ele.
      {n>0&&<> Já tens <strong style={{color:"#ffffff"}}>{n} {n===1?"convidado":"convidados"} = {eur(n*custo)}€</strong>.</>}
    </div>
  );
}

function ExpandableList({confirmed, waiting=[], gameInfo=null}) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{marginTop:4}}>
      {/* O número já está no pill "confirmados" ao lado — repetir aqui era
          a mesma contagem duas vezes seguidas; o botão só precisa de dizer
          o que faz. */}
      <button onClick={()=>setOpen(v=>!v)} style={{background:"rgba(0,0,0,0.2)",border:"none",borderRadius:20,padding:"3px 10px",color:"rgba(255,255,255,0.9)",fontSize:10,fontWeight:700,cursor:"pointer"}}>
        Ver lista {open?"▲":"▼"}
      </button>
      {open&&<div style={{marginTop:6}}>
        <div style={{display:"flex",flexWrap:"wrap",gap:3,marginBottom:waiting.length>0?6:0}}>
          {/* Por nome, não por ordem de confirmação — é assim que se
              procura alguém a olho num grupo grande. A lista de espera
              abaixo fica pela ordem da fila, porque aí a ordem é a
              informação (quem entra primeiro). */}
          {[...confirmed].sort((a,b)=>a.name.localeCompare(b.name,"pt")).map(p=><span key={p.id} style={{background:p.is_guest?"rgba(124,58,237,0.3)":"rgba(0,0,0,0.25)",borderRadius:20,padding:"2px 7px",fontSize:10,color:p.is_guest?"#c4b5fd":"rgba(255,255,255,0.85)",fontWeight:600}}>{p.name}{p.is_guest?" 👤":""}</span>)}
        </div>
        {waiting.length>0&&<>
          <div style={{fontSize:10,color:"#f87171",fontWeight:700,letterSpacing:1,marginBottom:4}}>⏳ LISTA DE ESPERA</div>
          {waiting.some(p=>p.is_guest)&&(()=>{const r=guestRelease(gameInfo,gameInfo?.guestReleaseMin??1890);return <div style={{fontSize:10,color:"#fca5a5",marginBottom:5,lineHeight:1.4}}>{r.passou?"Convidados entram se houver vaga.":`Convidados em espera até ${r.horas} antes do jogo (${r.label}), depois entram por ordem se houver vaga.`}</div>;})()}
          <div style={{display:"flex",flexWrap:"wrap",gap:3}}>
            {waiting.map((p,i)=><span key={p.id} style={{background:"rgba(220,38,38,0.2)",borderRadius:20,padding:"2px 7px",fontSize:10,color:"#fca5a5",fontWeight:600}}>{i+1}. {p.name}{p.is_guest?" 👤":""}</span>)}
          </div>
        </>}
      </div>}
    </div>
  );
}

// ── RESUMO DO JOGO PARA PARTILHAR ────────────────────────────────────────────
function shortDate(dateStr) {
  if(!dateStr) return "";
  const [,m,d]=dateStr.split("-");
  return `${d}/${m}`;
}
// Monta o texto que vai para o WhatsApp. As linhas que dependem de dados que
// podem não existir — vencedor, MVP, próximo jogo — são omitidas em vez de
// aparecerem vazias.
function buildGameSummary({historyGame, gameInfo, effectiveDate, piggybank=0}) {
  if(!historyGame) return "";
  const linhas=[`⚽ ${gameInfo?.app_name||"Hoje Há Jogo"} — ${shortDate(effectiveDate)}`,""];
  linhas.push(`👥 ${historyGame.players_count} ${historyGame.players_count===1?"jogou":"jogaram"}`);
  if(historyGame.winner_team) linhas.push(`🏆 Equipa ${historyGame.winner_team}`);
  if(historyGame.mvp_name)    linhas.push(`⭐ MVP: ${historyGame.mvp_name}`);
  linhas.push(`💰 Mealheiro do grupo: ${piggybank>0?"+":""}${piggybank}€`);
  if(gameInfo?.date&&gameInfo.date>effectiveDate){
    linhas.push("",`📅 Próximo jogo: ${formatDisplayDate(gameInfo.date)}${gameInfo.time?` às ${gameInfo.time}`:""}`);
    if(gameInfo.location) linhas.push(gameInfo.location);
  }
  linhas.push("","hojehajogo.pt");
  return linhas.join("\n");
}
// Encolhe a fonte até o texto caber na largura disponível — evita que um nome
// de equipa ou de MVP compridos saiam do cartão.
function fitFontSize(ctx,text,maxWidth,startSize,family,minSize=28){
  let size=startSize;
  while(size>minSize){
    ctx.font=`400 ${size}px "${family}", Impact, sans-serif`;
    if(ctx.measureText(text).width<=maxWidth) break;
    size-=4;
  }
  return size;
}
// O cartão visual que se partilha no WhatsApp em vez de texto corrido — a
// mesma informação que o resumo em texto sempre teve (resultado, MVP,
// mealheiro, próximo jogo), só que com a cor e o nome reais da equipa
// vencedora em vez de "Equipa A".
function roundRect(x,l,t,w,h,r){ x.beginPath(); x.moveTo(l+r,t); x.arcTo(l+w,t,l+w,t+h,r); x.arcTo(l+w,t+h,l,t+h,r); x.arcTo(l,t+h,l,t,r); x.arcTo(l,t,l+w,t,r); x.closePath(); }
async function buildGameCardImage({historyGame, gameInfo, effectiveDate, piggybank=0, teamConfig}){
  const W=1080,H=1350;
  const c=document.createElement("canvas"); c.width=W; c.height=H;
  const x=c.getContext("2d");
  try { await document.fonts.load('400 100px "Bebas Neue"'); await document.fonts.load('700 30px "DM Sans"'); } catch(e){}
  const BEBAS='"Bebas Neue", Impact, sans-serif', SANS='"DM Sans", system-ui, sans-serif';
  const gold="#d4af37", white="#ffffff", gray="#98a290", green="#4ade80", line="#23271c";

  // Equipas do jogo: presenças + convidados, guarda-redes à cabeça.
  let att=[];
  try{ const{data}=await supabase.from("game_attendance").select("player_name,team,gr").eq("group_id",historyGame.group_id).eq("game_date",historyGame.date); att=data||[]; }catch(e){}
  const conv=(Array.isArray(historyGame.convidados)?historyGame.convidados:[]).map(cv=>({player_name:cv.nome,team:cv.equipa,conv:true}));
  const todos=[...att,...conv];
  const equipa=t=>todos.filter(p=>p.team===t).sort((a,b)=>(b.gr?1:0)-(a.gr?1:0)||String(a.player_name).localeCompare(String(b.player_name)));
  const A=equipa("A"), B=equipa("B");

  // fundo: relvado escuro com riscas e brilho dourado em baixo
  x.fillStyle="#0a0c08"; x.fillRect(0,0,W,H);
  for(let i=0;i<10;i++){ x.fillStyle=i%2?"rgba(255,255,255,.012)":"rgba(0,0,0,0)"; x.fillRect(0,i*H/10,W,H/10); }
  const g=x.createRadialGradient(W/2,H+120,50,W/2,H+120,760); g.addColorStop(0,"rgba(212,175,55,.20)"); g.addColorStop(1,"rgba(212,175,55,0)");
  x.fillStyle=g; x.fillRect(0,0,W,H);

  x.textAlign="center";
  // cabeçalho
  x.fillStyle=gold; x.font=`400 30px ${BEBAS}`; x.fillText("RESULTADO FINAL",W/2,86);
  const nome=(gameInfo?.app_name||"Hoje Há Jogo").toUpperCase();
  const ts=fitFontSize(x,nome,W-160,70,"Bebas Neue",40); x.fillStyle=white; x.font=`400 ${ts}px ${BEBAS}`; x.fillText(nome,W/2,156);
  x.fillStyle=gray; x.font=`600 26px ${SANS}`; x.fillText(formatDisplayDate(effectiveDate),W/2,198);

  // marcador
  const top=240, bh=230;
  x.fillStyle="#12150e"; roundRect(x,70,top,W-140,bh,28); x.fill(); x.strokeStyle=line; x.lineWidth=2; x.stroke();
  const [ga,gb]=String(historyGame.resultado||"").split("-").map(s=>s.trim());
  const temRes=ga&&gb;
  const lado=(t,cx,align)=>{
    const ganhou=historyGame.winner_team===t, perdeu=historyGame.winner_team&&!ganhou;
    x.textAlign=align;
    x.fillStyle=ganhou?gold:gray; x.font=`700 22px ${SANS}`; x.fillText(ganhou?"VENCEDOR":" ",cx,top+88);
    x.fillStyle=perdeu?"#7d8573":white; x.font=`400 64px ${BEBAS}`; x.fillText(teamLabel(teamConfig,t).toUpperCase(),cx,top+150);
  };
  lado("A",120,"left"); lado("B",W-120,"right");
  x.textAlign="center";
  if(temRes){ x.fillStyle=white; x.font=`400 130px ${BEBAS}`; x.fillText(`${ga}`,W/2-62,top+160); x.fillText(`${gb}`,W/2+62,top+160); x.fillStyle="#4a5040"; x.font=`400 90px ${BEBAS}`; x.fillText("–",W/2,top+150); }
  else { x.fillStyle="#4a5040"; x.font=`400 70px ${BEBAS}`; x.fillText("VS",W/2,top+145); }

  // MVP
  let y=top+bh+46;
  if(historyGame.mvp_name){
    const r=44, cx=W/2-180;
    const mg=x.createLinearGradient(cx-r,y,cx+r,y+2*r); mg.addColorStop(0,"#f3d27a"); mg.addColorStop(1,"#b8901f");
    x.fillStyle=mg; x.beginPath(); x.arc(cx,y+r,r,0,Math.PI*2); x.fill();
    x.fillStyle="#1a1408"; x.font=`800 44px ${SANS}`; x.fillText(historyGame.mvp_name[0].toUpperCase(),cx,y+r+16);
    x.textAlign="left"; x.fillStyle=gold; x.font=`700 22px ${SANS}`; x.fillText("⭐ MVP DO JOGO",cx+r+24,y+34);
    x.fillStyle=white; const ms=fitFontSize(x,historyGame.mvp_name.toUpperCase(),W/2,58,"Bebas Neue",36); x.font=`400 ${ms}px ${BEBAS}`; x.fillText(historyGame.mvp_name.toUpperCase(),cx+r+24,y+84);
    x.textAlign="center";
  } else { x.fillStyle=gray; x.font=`600 26px ${SANS}`; x.fillText("⭐ Votação do MVP a decorrer",W/2,y+56); }
  y+=130;

  // equipas
  // Jogos antigos não guardaram as equipas: mostra quem jogou, em duas colunas.
  if(!A.length&&!B.length&&todos.length){
    x.strokeStyle=line; x.beginPath(); x.moveTo(90,y); x.lineTo(W-90,y); x.stroke(); y+=52;
    const ls=[...todos].sort((a,b)=>(b.gr?1:0)-(a.gr?1:0)||String(a.player_name).localeCompare(String(b.player_name)));
    x.textAlign="left"; x.fillStyle=gray; x.font=`700 22px ${SANS}`; x.fillText("QUEM JOGOU",110,y);
    const meio=Math.ceil(ls.length/2);
    ls.slice(0,16).forEach((p,i)=>{ const cx=i<meio?110:W/2+30, row=i<meio?i:i-meio; x.fillStyle=white; x.font=`500 30px ${SANS}`; x.fillText(`${p.gr?"🧤 ":""}${p.player_name}${p.player_name===historyGame.mvp_name?" ⭐":""}${p.conv?" (c)":""}`,cx,y+50+row*44); });
    x.textAlign="center";
  }
  if(A.length||B.length){
    x.strokeStyle=line; x.beginPath(); x.moveTo(90,y); x.lineTo(W-90,y); x.stroke(); y+=52;
    const col=(ls,t,cx)=>{
      x.textAlign="left";
      x.fillStyle=historyGame.winner_team===t?gold:gray; x.font=`700 22px ${SANS}`; x.fillText(`${teamLabel(teamConfig,t).toUpperCase()}${historyGame.winner_team===t?"  🏆":""}`,cx,y);
      ls.slice(0,8).forEach((p,i)=>{ x.fillStyle=white; x.font=`500 30px ${SANS}`; x.fillText(`${p.gr?"🧤 ":""}${p.player_name}${p.player_name===historyGame.mvp_name?" ⭐":""}${p.conv?" (c)":""}`,cx,y+50+i*44); });
    };
    col(A,"A",110); col(B,"B",W/2+30);
    x.strokeStyle=line; x.beginPath(); x.moveTo(W/2,y-20); x.lineTo(W/2,y+20+Math.max(A.length,B.length,1)*44); x.stroke();
    x.textAlign="center";
  }

  // rodapé: próximo jogo + mealheiro
  const fy=H-190;
  x.fillStyle="#12150e"; roundRect(x,70,fy,W-140,110,22); x.fill(); x.strokeStyle=line; x.stroke();
  const hasNext=!!(gameInfo?.date&&gameInfo.date>effectiveDate);
  x.textAlign="left"; x.fillStyle=gray; x.font=`700 20px ${SANS}`; x.fillText(hasNext?"PRÓXIMO JOGO":"JOGADORES",110,fy+42);
  x.fillStyle=white; x.font=`400 40px ${BEBAS}`;
  x.fillText(hasNext?`${formatDisplayDate(gameInfo.date).toUpperCase()}${gameInfo.time?` · ${gameInfo.time}`:""}`:`${historyGame.players_count} EM CAMPO`,110,fy+86);
  x.textAlign="right"; x.fillStyle=gray; x.font=`700 20px ${SANS}`; x.fillText("MEALHEIRO",W-110,fy+42);
  x.fillStyle=piggybank>=0?green:"#f87171"; x.font=`400 40px ${BEBAS}`; x.fillText(`${piggybank>0?"+":""}${piggybank}€`,W-110,fy+86);
  x.textAlign="center"; x.fillStyle=gray; x.font=`600 24px ${SANS}`; x.fillText("⚽ hojehajogo.pt",W/2,H-36);

  return new Promise(resolve=>c.toBlob(resolve,"image/png"));
}
function PartilharResumoButton({historyGame, gameInfo, effectiveDate, piggybank=0, isAdmin=false, teamConfig={}}) {
  const [estado,setEstado]=useState("idle"); // idle | a-gerar | pre-visualizar | partilhado | descarregado
  const [preview,setPreview]=useState(null); // {blob,url} — para rever o cartão antes de enviar
  // Só o admin partilha o resumo — é ele que fecha o jogo e responde pelas contas.
  if(!historyGame||!isAdmin) return null;
  const fecharPreview=()=>{ if(preview?.url) URL.revokeObjectURL(preview.url); setPreview(null); };
  const gerar=async()=>{
    setEstado("a-gerar");
    try{
      const blob=await buildGameCardImage({historyGame,gameInfo,effectiveDate,piggybank,teamConfig});
      setPreview({blob,url:URL.createObjectURL(blob)});
      setEstado("pre-visualizar");
    } catch(e){
      console.error("Não foi possível gerar o cartão, a usar texto:",e);
      // Rede de segurança: se o canvas falhar por algum motivo, mantém-se a
      // partilha por texto que já existia, em vez de o botão não fazer nada.
      const texto=buildGameSummary({historyGame,gameInfo,effectiveDate,piggybank});
      try{
        if(navigator.share){ await navigator.share({text:texto}); }
        else { await navigator.clipboard.writeText(texto); setEstado("partilhado"); setTimeout(()=>setEstado("idle"),2200); return; }
      } catch(e2){ if(!(e2&&e2.name==="AbortError")) console.error("Falha também no texto:",e2); }
      setEstado("idle");
    }
  };
  const confirmarPartilha=async()=>{
    const {blob}=preview;
    const file=new File([blob],`hoje-ha-jogo-${effectiveDate}.png`,{type:"image/png"});
    try{
      if(navigator.canShare&&navigator.canShare({files:[file]})){
        await navigator.share({files:[file],title:"Hoje Há Jogo"});
        fecharPreview(); setEstado("idle"); return;
      }
      // Sem suporte a partilhar imagens (ex: desktop): descarrega o ficheiro
      // para a pessoa anexar à mão no WhatsApp.
      const url=URL.createObjectURL(blob);
      const a=document.createElement("a");
      a.href=url; a.download=file.name; a.click();
      URL.revokeObjectURL(url);
      fecharPreview(); setEstado("descarregado"); setTimeout(()=>setEstado("idle"),2200);
    } catch(e){
      fecharPreview();
      if(e&&e.name==="AbortError"){ setEstado("idle"); return; } // cancelou a partilha
      console.error("Falha ao partilhar a imagem, a tentar texto:",e);
      // Rede de segurança: se a partilha da imagem falhar por outro motivo
      // (ex: política de permissões do browser), mantém-se a partilha por
      // texto que já existia, em vez de ficar sem feedback nenhum.
      const texto=buildGameSummary({historyGame,gameInfo,effectiveDate,piggybank});
      try{
        if(navigator.share){ await navigator.share({text:texto}); setEstado("idle"); }
        else { await navigator.clipboard.writeText(texto); setEstado("partilhado"); setTimeout(()=>setEstado("idle"),2200); }
      } catch(e2){ if(!(e2&&e2.name==="AbortError")) console.error("Falha também no texto:",e2); setEstado("idle"); }
    }
  };
  const textos={idle:"🖼️ PARTILHAR CARTÃO","a-gerar":"A preparar…",partilhado:"RESUMO COPIADO ✓",descarregado:"CARTÃO GUARDADO ✓"};
  return (
    <>
      <button onClick={gerar} disabled={estado==="a-gerar"} style={{marginTop:12,width:"100%",background:"#141414",border:"1px solid #2e3324",borderRadius:10,padding:"10px 14px",color:"#ffffff",fontSize:12,fontWeight:800,letterSpacing:0.5,cursor:estado==="a-gerar"?"default":"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8,opacity:estado==="a-gerar"?0.7:1}}>
        {textos[estado]||"🖼️ PARTILHAR CARTÃO"}
      </button>
      {estado==="pre-visualizar"&&preview&&(
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.8)",zIndex:2000,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:20,gap:16}} onClick={()=>{fecharPreview();setEstado("idle");}}>
          <img src={preview.url} alt="Pré-visualização do cartão" onClick={e=>e.stopPropagation()} style={{maxWidth:"100%",maxHeight:"65vh",borderRadius:12,boxShadow:"0 8px 24px rgba(0,0,0,0.6)"}}/>
          <div onClick={e=>e.stopPropagation()} style={{display:"flex",gap:10,width:"100%",maxWidth:340}}>
            <button onClick={()=>{fecharPreview();setEstado("idle");}} style={{flex:1,padding:"12px",borderRadius:10,border:"1px solid #262626",background:"transparent",color:"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>Cancelar</button>
            <button onClick={confirmarPartilha} style={{flex:1,padding:"12px",borderRadius:10,border:"none",background:"linear-gradient(180deg,#2fd66b,#1ea851)",color:"#04240f",fontWeight:800,fontSize:13,cursor:"pointer",fontFamily:"'DM Sans',sans-serif"}}>Partilhar</button>
          </div>
        </div>
      )}
    </>
  );
}

// ── GAME HEADER — design limpo e profissional ────────────────────────────────
// ── CONVIDAR PARA O GRUPO ────────────────────────────────────────────────────
// Um grupo acabado de criar não vale nada sem gente lá dentro, e é logo a
// seguir a criá-lo que a pessoa está mais disposta a convidar. Estas peças são
// usadas nos dois sítios onde isso acontece: no ecrã de "Grupo criado!" e no
// cartão que fica no topo do admin enquanto o grupo estiver vazio.

// O link leva o código com ele: quem tocar entra direto, sem ter de copiar nada
// nem perceber onde se escreve um código.
function inviteLink(code) {
  return `https://hojehajogo.pt?code=${code}`;
}

function inviteMessage(code, groupName) {
  const nome = groupName ? ` "${groupName}"` : "";
  return `Bora jogar! ⚽\n\nJunta-te ao nosso grupo${nome} na Hoje Há Jogo — confirmas presença, vês as equipas e as contas ficam todas certas.\n\n👉 ${inviteLink(code)}\n\n(ou usa o código ${code} na app)`;
}

// Ícone do WhatsApp. Desenhado à mão em SVG porque não podemos carregar imagens
// de fora — e fica nítido em qualquer tamanho.
function WhatsAppIcon({size=18}) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M17.47 14.38c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.17-.17.2-.35.22-.65.07-.3-.15-1.26-.46-2.4-1.48-.89-.79-1.49-1.77-1.66-2.07-.17-.3-.02-.46.13-.61.13-.13.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.07-.15-.67-1.62-.92-2.22-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.79.37-.27.3-1.04 1.02-1.04 2.48s1.06 2.88 1.21 3.08c.15.2 2.1 3.2 5.08 4.49.71.31 1.26.49 1.69.62.71.23 1.36.19 1.87.12.57-.09 1.76-.72 2.01-1.41.25-.7.25-1.29.17-1.42-.07-.12-.27-.2-.57-.35z"/>
      <path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2 22l5.25-1.38a9.86 9.86 0 0 0 4.79 1.22h.01c5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.82 9.82 0 0 0 12.04 2zm0 18.13h-.01a8.2 8.2 0 0 1-4.19-1.15l-.3-.18-3.12.82.83-3.04-.2-.31a8.19 8.19 0 0 1-1.26-4.36c0-4.54 3.7-8.23 8.25-8.23a8.2 8.2 0 0 1 8.24 8.24c0 4.54-3.7 8.23-8.24 8.23z"/>
    </svg>
  );
}

// Abre o WhatsApp com a mensagem já escrita e deixa a pessoa escolher a
// conversa. O wa.me funciona no telemóvel e no computador.
function BotaoWhatsApp({code, groupName, texto="Convidar para o grupo", style={}}) {
  if(!code) return null;
  const href=`https://wa.me/?text=${encodeURIComponent(inviteMessage(code,groupName))}`;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer"
       style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8,padding:"14px",
               background:"#25D366",color:"#052e16",borderRadius:12,fontWeight:800,fontSize:14,
               textDecoration:"none",...style}}>
      <WhatsAppIcon size={19}/> {texto}
    </a>
  );
}

// ── REDES SOCIAIS ──────────────────────────────────────────────────────────
// Endereços públicos das páginas da app. Deixar vazio esconde o botão — mais
// vale não haver botão nenhum do que um que leva a lado nenhum.
//
// O endereço do Instagram chegou com um "?stkn=..." no fim: isso é um código
// de partilha pessoal de quem copiou o link, não faz parte do endereço da
// página, e não tem nada que andar dentro de uma app que vai para toda a
// gente. Aqui fica só o endereço público.
// O do Facebook é o link curto de partilha da página. É público — qualquer
// pessoa o pode abrir, ao contrário do código do Instagram — mas é opaco e um
// dia pode deixar de servir. Se aparecer o endereço direito
// (facebook.com/nome-da-página), troca-se aqui.
const REDES_SOCIAIS = {
  instagram: "https://www.instagram.com/hoje.ha.jogo",
  facebook: "https://www.facebook.com/share/1BJcbw9zHz/",
};

function InstagramIcon({size=18}) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.9">
      <rect x="2.5" y="2.5" width="19" height="19" rx="5.5"/>
      <circle cx="12" cy="12" r="4.2"/>
      <circle cx="17.6" cy="6.4" r="1.15" fill="currentColor" stroke="none"/>
    </svg>
  );
}

function FacebookIcon({size=18}) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor">
      <path d="M22 12a10 10 0 1 0-11.56 9.88v-6.99H7.9V12h2.54V9.8c0-2.5 1.49-3.89 3.77-3.89 1.09 0 2.24.2 2.24.2v2.46h-1.26c-1.24 0-1.63.77-1.63 1.56V12h2.78l-.44 2.89h-2.34v6.99A10 10 0 0 0 22 12Z"/>
    </svg>
  );
}

function SegueNos() {
  const redes=[
    REDES_SOCIAIS.instagram&&{chave:"ig",nome:"Instagram",href:REDES_SOCIAIS.instagram,icone:<InstagramIcon size={17}/>,cor:"#e1306c"},
    REDES_SOCIAIS.facebook&&{chave:"fb",nome:"Facebook",href:REDES_SOCIAIS.facebook,icone:<FacebookIcon size={17}/>,cor:"#1877f2"},
  ].filter(Boolean);
  if(!redes.length) return null;
  return (
    <div style={{marginTop:14}}>
      <div style={{fontSize:10,fontWeight:700,color:"#98a290",letterSpacing:2,marginBottom:8}}>SEGUE-NOS</div>
      <div style={{display:"flex",gap:8}}>
        {redes.map(r=>(
          <a key={r.chave} href={r.href} target="_blank" rel="noopener noreferrer"
             style={{flex:1,display:"flex",alignItems:"center",justifyContent:"center",gap:8,background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"12px",color:r.cor,fontSize:13,fontWeight:700,textDecoration:"none"}}>
            {r.icone}<span style={{color:"white"}}>{r.nome}</span>
          </a>
        ))}
      </div>
    </div>
  );
}

// ── AVISO DAS NOTIFICAÇÕES ─────────────────────────────────────────────────
const NOTIF_ADIADO_KEY = "hhj_notif_adiado";
const UM_DIA = 24*60*60*1000;

// "granted" | "denied" | "default" | "indisponivel"
function estadoNotificacoes() {
  try{
    // No iPhone o push só existe com a app instalada no ecrã principal: no
    // Safari normal o objeto Notification nem sequer aparece. Distinguir isto
    // de um bloqueio importa, porque a solução é completamente diferente.
    if(typeof window==="undefined"||!("Notification" in window)) return "indisponivel";
    return Notification.permission;
  }catch(e){ return "indisponivel"; }
}

function AvisoNotificacoes({playerId,groupId}) {
  const [estado,setEstado]=useState(estadoNotificacoes);
  const [aPedir,setAPedir]=useState(false);
  const [adiado,setAdiado]=useState(()=>{
    try{ return Number(localStorage.getItem(NOTIF_ADIADO_KEY)||0)>Date.now(); }
    catch(e){ return false; }
  });

  // Quem vai às definições do telemóvel ligar as notificações volta à app sem
  // recarregar a página. Sem isto, o cartão continuava a dizer que estão
  // desligadas depois de a pessoa as ter ligado.
  useEffect(()=>{
    const rever=()=>setEstado(estadoNotificacoes());
    document.addEventListener("visibilitychange",rever);
    window.addEventListener("focus",rever);
    return ()=>{
      document.removeEventListener("visibilitychange",rever);
      window.removeEventListener("focus",rever);
    };
  },[]);

  if(estado==="granted"||adiado) return null;

  const adiar=(dias)=>{
    try{ localStorage.setItem(NOTIF_ADIADO_KEY,String(Date.now()+dias*UM_DIA)); }catch(e){}
    setAdiado(true);
  };

  const ativar=async()=>{
    setAPedir(true);
    await pedirPermissaoNotificacoes(playerId,groupId);
    setEstado(estadoNotificacoes());
    setAPedir(false);
  };

  // Neutro, não dourado: a contagem decrescente do FieldHeader já é o
  // dourado deste ecrã, e a Regra do Ouro Raro do DESIGN.md só permite um.
  const caixa={background:"#141414",border:"1px solid #262626",borderRadius:14,padding:14,marginBottom:14};
  const titulo={fontSize:13,fontWeight:800,color:"white",marginBottom:4};
  const texto={fontSize:12,color:"#aab3a3",lineHeight:1.5};
  const adiarBtn={background:"transparent",border:"none",color:"#aab3a3",fontSize:12,cursor:"pointer",marginTop:4,padding:"10px 12px",minHeight:40};

  // Depois de um bloqueio, nenhum código consegue voltar a perguntar — só a
  // própria pessoa nas definições. Por isso aqui não há botão: há instruções.
  if(estado==="denied"){
    return (
      <div style={caixa}>
        <div style={titulo}>🔕 As notificações estão bloqueadas</div>
        <div style={texto}>
          Não te conseguimos avisar quando abre vaga, quando o jogo é marcado ou quando tens de pagar.
          Para ligar, tens de o fazer nas definições do telemóvel:
          <div style={{marginTop:8,color:"#a8ae9c"}}>
            <strong>Android:</strong> menu do browser → Definições do site → Notificações → Permitir<br/>
            <strong>iPhone:</strong> Definições → Notificações → Hoje Há Jogo
          </div>
        </div>
        <button onClick={()=>adiar(30)} style={adiarBtn}>Não me lembres</button>
      </div>
    );
  }

  if(estado==="indisponivel"){
    return (
      <div style={caixa}>
        <div style={titulo}>📲 Instala a app para receberes avisos</div>
        <div style={texto}>
          Neste telemóvel as notificações só funcionam com a app instalada no ecrã principal.
          Toca no botão <strong>Partilhar</strong> do browser e escolhe <strong>"Adicionar ao Ecrã Principal"</strong>.
        </div>
        <button onClick={()=>adiar(14)} style={adiarBtn}>Agora não</button>
      </div>
    );
  }

  return (
    <div style={caixa}>
      <div style={titulo}>🔔 Liga as notificações</div>
      <div style={{...texto,marginBottom:12}}>
        Avisamos-te quando <strong style={{color:"#a8ae9c"}}>abrir vaga</strong>, quando o jogo for marcado e quando tiveres contas por acertar. Sem isto, tens de andar a espreitar a app.
      </div>
      <button onClick={ativar} disabled={aPedir} style={{width:"100%",padding:"13px",background:aPedir?"#0d0f0a":"#1c2016",border:"1px solid #262626",borderRadius:12,color:"white",fontWeight:800,fontSize:14,cursor:aPedir?"default":"pointer"}}>
        {aPedir?"A pedir...":"Ativar notificações"}
      </button>
      <button onClick={()=>adiar(7)} style={adiarBtn}>Agora não</button>
    </div>
  );
}

// Sobe do valor antigo para o novo em vez de saltar direto — o mesmo
// truque que já fazia a lista do mockup da landing parecer viva.
function useCountUp(value, duration=500) {
  const [display, setDisplay] = useState(value);
  const prevRef = useRef(value);
  useEffect(()=>{
    const from = prevRef.current, to = value;
    if(from===to) return;
    const inicio = performance.now();
    let frame;
    const passo = (agora) => {
      const t = Math.min(1, (agora-inicio)/duration);
      setDisplay(Math.round(from + (to-from)*t));
      if(t<1) frame = requestAnimationFrame(passo);
      else prevRef.current = to;
    };
    frame = requestAnimationFrame(passo);
    return ()=>cancelAnimationFrame(frame);
  },[value, duration]);
  return display;
}
// Convite para o grupo, ao lado da contagem. Os quatro primeiros grupos de
// fora (13–21/11) foram criados e nunca convidaram ninguém: o convite vivia
// em "Gerir". Aqui fica à vista de todos, admin e jogadores — quem entra pelo
// link continua a precisar da aprovação do admin.
// Grupo ainda vazio: o admin criou o jogo mas não convidou ninguém.
// Fica no topo até entrar a primeira pessoa.
function GrupoVazio({groupId, groupName}) {
  const [code,setCode]=useState(null);
  useEffect(()=>{
    if(!groupId) return;
    let vivo=true;
    supabase.from("groups").select("invite_code").eq("id",groupId).maybeSingle()
      .then(({data})=>{ if(vivo&&data?.invite_code) setCode(data.invite_code); },()=>{});
    return ()=>{ vivo=false; };
  },[groupId]);
  if(!code) return null;
  const href=`https://wa.me/?text=${encodeURIComponent(inviteMessage(code,groupName))}`;
  return (
    <div className="grupo-vazio" style={{margin:"12px 0",padding:"14px 16px",borderRadius:14,background:"rgba(212,175,55,0.08)",border:"1px solid rgba(212,175,55,0.35)"}}>
      <div style={{fontWeight:800,color:"#fff",fontSize:15}}>O teu grupo ainda está vazio</div>
      <div style={{color:"#aab3a3",fontSize:13,marginTop:4}}>Envia o convite no grupo do WhatsApp para a malta começar a responder.</div>
      <a href={href} target="_blank" rel="noopener noreferrer" style={{marginTop:10,display:"flex",alignItems:"center",justifyContent:"center",gap:8,padding:"11px 14px",borderRadius:10,background:"#25D366",color:"#0a0b08",fontWeight:800,textDecoration:"none"}}>
        <WhatsAppIcon size={18}/> Enviar convite no WhatsApp
      </a>
    </div>
  );
}

function ConvidarParaGrupo({groupId, groupName}) {
  const [code,setCode]=useState(null);
  useEffect(()=>{
    if(!groupId) return;
    let vivo=true;
    supabase.from("groups").select("invite_code").eq("id",groupId).maybeSingle()
      .then(({data})=>{ if(vivo&&data?.invite_code) setCode(data.invite_code); },()=>{});
    return ()=>{ vivo=false; };
  },[groupId]);
  if(!code) return null;
  const href=`https://wa.me/?text=${encodeURIComponent(inviteMessage(code,groupName))}`;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="convidar-grupo" aria-label="Convidar amigos para o grupo pelo WhatsApp">
      <WhatsAppIcon size={18}/>
      <span><b>Convidar</b><small>para o grupo</small></span>
    </a>
  );
}

// Lembrar quem ainda não respondeu. Antes era preciso ir ao WhatsApp e
// escrever os nomes à mão — o trabalho que quem organiza repete todas as
// semanas. Um toque abre o WhatsApp com a mensagem pronta, com os nomes.
function mensagemLembrete({notYet=[],confirmed=[],gameInfo,maxPlayers}) {
  const quando=gameInfo?.date?formatDisplayDate(gameInfo.date):"o próximo jogo";
  const MAX=15;
  const nomes=notYet.map(p=>p.name).filter(Boolean);
  const lista=nomes.length>MAX?`${nomes.slice(0,MAX).join(", ")} e mais ${nomes.length-MAX}`:nomes.join(", ");
  return `⚽ ${quando}${gameInfo?.time?` às ${gameInfo.time}`:""} — já somos ${confirmed.length}/${maxPlayers}.\n\nAinda falta responder: ${lista}.\n\nVais ou não vais? Responde aqui 👉 https://hojehajogo.pt`;
}
function LembrarSemResposta({notYet=[],confirmed=[],gameInfo,maxPlayers}) {
  if(!notYet.length||confirmed.length>=maxPlayers) return null;
  const href=`https://wa.me/?text=${encodeURIComponent(mensagemLembrete({notYet,confirmed,gameInfo,maxPlayers}))}`;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="lembrar-sem-resposta">
      <span aria-hidden="true">📣</span>
      <span>Lembrar {notYet.length===1?"quem falta responder":`os ${notYet.length} que faltam responder`}</span>
      <WhatsAppIcon size={15}/>
    </a>
  );
}

// Botão de partilha pelo WhatsApp, no mesmo estilo do "Lembrar".
function BotaoAcaoWhatsApp({texto, emoji, mensagem, style={}}) {
  const href=`https://wa.me/?text=${encodeURIComponent(mensagem)}`;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="lembrar-sem-resposta" style={style}>
      <span aria-hidden="true">{emoji}</span><span>{texto}</span><WhatsAppIcon size={15}/>
    </a>
  );
}

// Cobrar o grupo todo de uma vez: uma mensagem para o grupo de WhatsApp com
// quem deve quanto e o MB WAY. Até aqui só havia o lembrete pessoa a pessoa.
function mensagemCobranca(devedores, mbwayNumber) {
  const linhas=devedores.map(m=>`• ${m.name}: ${m.total}€`).join("\n");
  const total=eur(devedores.reduce((s,m)=>s+Number(m.total),0));
  return `💸 Contas do futebol — faltam ${total}€\n\n${linhas}${mbwayNumber?`\n\nMB WAY: ${mbwayNumber}`:""}\n\nVê o que deves 👉 https://hojehajogo.pt`;
}

// As equipas sorteadas, prontas a colar no grupo.
function mensagemEquipas(confirmed, sportType, teamConfig, gameInfo) {
  const letras=["A","B","C"].slice(0,numTeamsFor(confirmed.length,sportType));
  const blocos=letras.map(t=>{ const js=confirmed.filter(p=>p.team===t); return js.length?`*${teamLabel(teamConfig,t)}*\n${js.map((p,i)=>`${i+1}. ${p.name}`).join("\n")}`:null; }).filter(Boolean);
  const sup=confirmed.filter(p=>!p.team||p.team==="SUB");
  if(sup.length) blocos.push(`*Suplentes*\n${sup.map(p=>p.name).join(", ")}`);
  const quando=gameInfo?.date?formatDisplayDate(gameInfo.date):"";
  return `🎽 Equipas${quando?` — ${quando}`:""}${gameInfo?.time?` às ${gameInfo.time}`:""}\n\n${blocos.join("\n\n")}`;
}

// Pedir reforços quando faltam poucos e o jogo está perto. Usa o link da vaga
// aberta se estiver ligada (entra sem conta); senão, o convite do grupo.
function PedirReforcos({spotsLeft, gameInfo, inviteCode}) {
  if(!gameInfo?.date||spotsLeft<1||spotsLeft>3) return null;
  const [y,m,d]=gameInfo.date.split("-").map(Number); const [h,mi]=(gameInfo.time||"22:30").split(":").map(Number);
  const faltaHoras=(new Date(y,m-1,d,h,mi)-new Date())/36e5;
  if(faltaHoras<0||faltaHoras>48) return null;
  const vaga=gameInfo.open_join_enabled&&gameInfo.open_join_code;
  const link=vaga?`https://hojehajogo.pt?vaga=${gameInfo.open_join_code}`:(inviteCode?inviteLink(inviteCode):"https://hojehajogo.pt");
  const quando=formatDisplayDate(gameInfo.date);
  const msg=`🚨 ${spotsLeft===1?"Falta 1":`Faltam ${spotsLeft}`} para o jogo de ${quando} às ${gameInfo.time||"22:30"}${gameInfo.location&&gameInfo.location!=="A definir"?`, ${gameInfo.location}`:""}!\n\nQuem quer vir? Entra aqui 👉 ${link}`;
  return (
    <div style={{background:"rgba(251,191,36,0.08)",border:"1px solid rgba(251,191,36,0.35)",borderRadius:12,padding:"12px 14px",marginBottom:12}}>
      <div style={{fontSize:13,fontWeight:800,color:"#fbbf24",marginBottom:2}}>{spotsLeft===1?"Falta 1 jogador":`Faltam ${spotsLeft} jogadores`}</div>
      <div style={{fontSize:12,color:"#a3a897",lineHeight:1.45}}>{vaga?"Partilha a vaga aberta: quem entrar não precisa de conta.":"Partilha num grupo de WhatsApp para arranjar reforços."}</div>
      <BotaoAcaoWhatsApp emoji="🚨" texto="Pedir reforços" mensagem={msg}/>
    </div>
  );
}

function FieldHeader({gameInfo,cdStr,confirmed,notYet,naoVao,waiting,viewingDate,setViewingDate,historyGame,isViewingHistory,effectiveDate,attendance,extraRight,isLoggedIn=true,maxPlayers=15,isAdmin=false}) {
  const confirmadosAnimado=useCountUp(confirmed.length);
  const pct=Math.round((confirmed.length/maxPlayers)*100);
  const canFwd=viewingDate&&viewingDate<gameInfo.date;
  const now=new Date();
  const [gy,gm,gd]=(gameInfo.date||"2099-01-01").split("-").map(Number);
  const [gh,gmin]=(gameInfo.time||"22:30").split(":").map(Number);
  const gameStart=new Date(gy,gm-1,gd,gh,gmin);
  const gameEnd=new Date(gameStart.getTime()+3.5*60*60*1000);
  const isLive=now>=gameStart&&now<gameEnd;
  const isOver=now>=gameEnd;
  return (
    <div style={{background:"#141414",borderBottom:"1px solid #262626",padding:"16px",boxShadow:"0 2px 8px rgba(0,0,0,0.45)",position:"relative",zIndex:1}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
        <div>
          <div style={{fontSize:10,fontWeight:700,color:"#98a290",letterSpacing:2,marginBottom:3}}>GRUPO</div>
          <div style={{fontSize:20,fontWeight:800,color:"white",letterSpacing:0.5}}>{gameInfo.app_name||"Hoje Há Jogo"}</div>
        </div>
        <div style={{display:"flex",gap:6,alignItems:"center"}}>
          <button style={{background:"#262626",border:"1px solid #2e3324",borderRadius:10,padding:"0 10px 0 7px",minHeight:36,cursor:"pointer",color:"#c9cdbf",display:"flex",alignItems:"center",gap:3,fontSize:11,fontWeight:700}} aria-label="Ver jogo anterior" title="Ver jogo anterior" onClick={()=>setViewingDate(prevWeek(effectiveDate))}><Icon name="left" size={14}/> <span style={{whiteSpace:"nowrap"}}>Jogo anterior</span></button>
          {isViewingHistory&&<button style={{background:"#262626",border:"1px solid #262626",borderRadius:10,padding:"0 10px",minHeight:36,cursor:"pointer",color:"#d4af37",fontSize:11,fontWeight:800}} onClick={()=>setViewingDate(null)}>HOJE</button>}
          {canFwd&&<button style={{background:"#262626",border:"1px solid #2e3324",borderRadius:10,minWidth:36,minHeight:36,justifyContent:"center",cursor:"pointer",color:"#c9cdbf",display:"flex",alignItems:"center"}} aria-label="Ver jogo seguinte" title="Ver jogo seguinte" onClick={()=>setViewingDate(nextWeek(viewingDate))}><Icon name="right" size={14}/></button>}
          {extraRight}
        </div>
      </div>
      {isViewingHistory?(
        <div style={{background:"#0a0b08",borderRadius:12,padding:"14px 16px",border:"1px solid #262626"}}>
          <div style={{fontSize:11,color:"#aab3a3",fontWeight:700,letterSpacing:1,marginBottom:10,textTransform:"capitalize"}}>{formatDisplayDate(effectiveDate)}</div>
          {historyGame?(
            <div>
              <div style={{display:"flex",gap:20,flexWrap:"wrap",marginBottom:10}}>
                <div><div style={{fontSize:28,fontWeight:800,color:"#4ade80",lineHeight:1}}>{historyGame.players_count}</div><div style={{fontSize:10,color:"#98a290",letterSpacing:1,marginTop:2}}>JOGADORES</div></div>
                {historyGame.winner_team&&<div><div style={{fontSize:28,fontWeight:800,color:"#60a5fa",lineHeight:1}}>Equipa {historyGame.winner_team}</div><div style={{fontSize:10,color:"#98a290",letterSpacing:1,marginTop:2}}>VENCEDOR</div></div>}
                {historyGame.mvp_name&&<div><div style={{fontSize:28,fontWeight:800,color:"#f472b6",lineHeight:1}}>{historyGame.mvp_name}</div><div style={{fontSize:10,color:"#98a290",letterSpacing:1,marginTop:2}}>MVP</div></div>}
              </div>
              {attendance&&attendance.filter(a=>a.game_date===effectiveDate).length>0&&(
                <div style={{display:"flex",flexWrap:"wrap",gap:4}}>{attendance.filter(a=>a.game_date===effectiveDate).map((a,i)=><span key={i} style={{background:"#262626",borderRadius:20,padding:"3px 10px",fontSize:11,color:"#aab3a3",fontWeight:600}}>{a.player_name}</span>)}</div>
              )}
            </div>
          ):<div style={{fontSize:13,color:"#98a290"}}>Sem registo para esta semana</div>}
        </div>
      ):isLive?(
        <div style={{background:"#0a0b08",borderRadius:12,padding:"14px 16px",border:"1px solid #1ea85133",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{background:"#141414",border:"1px solid #1ea85155",borderRadius:20,padding:"4px 12px",display:"inline-flex",alignItems:"center",gap:6,marginBottom:10}}>
              <div style={{width:6,height:6,borderRadius:"50%",background:"#1ea851"}}/>
              <span style={{fontSize:11,color:"#4ade80",fontWeight:800,letterSpacing:1}}>A JOGAR</span>
            </div>
            <div style={{fontSize:13,color:"#aab3a3",textTransform:"capitalize"}}>{formatDisplayDate(gameInfo.date)}</div>
            <div style={{display:"flex",gap:12,marginTop:4,flexWrap:"wrap"}}>
              <div style={{display:"flex",alignItems:"center",gap:5,color:"#aab3a3"}}><Icon name="clock" size={12}/><span style={{fontSize:12,fontWeight:600}}>{gameInfo.time}</span></div>
              {gameInfo.location&&gameInfo.location!=="A definir"&&<div onClick={()=>openLocationInMaps(gameInfo.location)} style={{display:"flex",alignItems:"center",gap:5,color:"#4ade80",cursor:"pointer"}}><Icon name="pin" size={12}/><span style={{fontSize:12,fontWeight:600,textDecoration:"underline"}}>{gameInfo.location}</span></div>}
            </div>
          </div>
          <div style={{textAlign:"right"}}>
            <div style={{fontSize:10,color:"#98a290",fontWeight:700,letterSpacing:1,marginBottom:4}}>JOGADORES</div>
            <div style={{fontSize:40,fontWeight:900,color:"#4ade80",lineHeight:1}}>{confirmed.length}</div>
          </div>
        </div>
      ):isOver?(
        <div style={{background:"#0a0b08",borderRadius:12,padding:"14px 16px",border:"1px solid #262626"}}>
          <div style={{background:"#262626",border:"1px solid #262626",borderRadius:20,padding:"4px 12px",display:"inline-flex",alignItems:"center",gap:6,marginBottom:10}}>
            <span style={{fontSize:11,color:"#aab3a3",fontWeight:800,letterSpacing:1}}>JOGO TERMINADO</span>
          </div>
          <div style={{fontSize:13,color:"#aab3a3",textTransform:"capitalize",marginBottom:4}}>{formatDisplayDate(gameInfo.date)}</div>
          <div style={{fontSize:12,color:"#98a290"}}>A aguardar fecho automático...</div>
        </div>
      ):(
        <>
          <div style={{background:"#0a0b08",borderRadius:12,padding:"16px",marginBottom:12,border:"1px solid #262626",position:"relative",overflow:"hidden"}}>
            <div style={{position:"absolute",top:-60,left:-60,width:160,height:160,borderRadius:"50%",background:"radial-gradient(circle,rgba(30,168,81,0.16) 0%,rgba(30,168,81,0) 70%)",pointerEvents:"none"}}/>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",gap:12,position:"relative"}}>
              <div style={{minWidth:0}}>
                <div style={{background:"#141414",border:"1px solid #262626",borderRadius:20,padding:"3px 10px",display:"inline-flex",alignItems:"center",gap:6,marginBottom:10}}>
                  <div style={{width:5,height:5,borderRadius:"50%",background:"#98a290"}}/>
                  <span style={{fontSize:10,color:"#aab3a3",fontWeight:800,letterSpacing:1}}>PRÓXIMO JOGO</span>
                </div>
                <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:24,color:"white",letterSpacing:1,textTransform:"capitalize",lineHeight:1.1}}>{formatDisplayDate(gameInfo.date)}</div>
                <div style={{display:"flex",flexDirection:"column",gap:4,marginTop:8}}>
                  <div style={{display:"flex",alignItems:"center",gap:6,color:"#aab3a3"}}>
                    <Icon name="clock" size={13}/><span style={{fontSize:12,fontWeight:600}}>{gameInfo.time}</span>
                  </div>
                  {gameInfo.location==="A definir"&&<div style={{display:"flex",alignItems:"center",gap:6,color:"#aab3a3"}}><Icon name="pin" size={13}/><span style={{fontSize:12,fontWeight:600}}>Local por definir</span></div>}
                  {gameInfo.location&&gameInfo.location!=="A definir"&&(
                    <div onClick={()=>openLocationInMaps(gameInfo.location)} style={{display:"flex",alignItems:"center",gap:6,color:"#4ade80",cursor:"pointer"}}>
                      <Icon name="pin" size={13}/><span style={{fontSize:12,fontWeight:600,textDecoration:"underline"}}>{gameInfo.location}</span>
                    </div>
                  )}
                </div>
              </div>
              <div style={{flexShrink:0,display:"flex",flexDirection:"column",gap:10,alignItems:"stretch"}}>
                <div style={{background:"#141414",border:"1px solid #262626",borderRadius:10,padding:"10px 14px",textAlign:"center",boxShadow:"inset 0 2px 6px rgba(0,0,0,0.5)"}}>
                  <div style={{fontSize:10,color:"#98a290",fontWeight:800,letterSpacing:1.5,marginBottom:2}}>FALTAM</div>
                  <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:38,color:"#d4af37",lineHeight:1,letterSpacing:1,fontVariantNumeric:"tabular-nums"}}>{cdStr}</div>
                </div>
                {isLoggedIn&&<ConvidarParaGrupo groupId={gameInfo.group_id} groupName={gameInfo.app_name}/>}
              </div>
            </div>
          </div>
          <div style={{marginBottom:10}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:6}}>
              <span style={{fontSize:11,color:"#98a290",fontWeight:700,letterSpacing:1}}>CONFIRMADOS</span>
              <span style={{fontSize:11,color:pct>=100?"#f87171":"#98a290",fontWeight:700}}>{confirmadosAnimado} / {maxPlayers}</span>
            </div>
            <div style={{height:6,background:"#262626",borderRadius:99,overflow:"hidden"}}>
              <div style={{width:"100%",height:"100%",background:pct>=100?"#dc2626":"#1ea851",borderRadius:99,transform:`scaleX(${Math.min(pct,100)/100})`,transformOrigin:"left",transition:"transform 0.6s"}}/>
            </div>
            {pct>=100&&<div style={{marginTop:8,background:"rgba(220,38,38,0.15)",border:"1px solid rgba(220,38,38,0.4)",borderRadius:10,padding:"8px 12px",display:"flex",alignItems:"center",gap:8}}>
              <span style={{fontSize:16}}>🔒</span>
              <span style={{fontSize:12,fontWeight:800,color:"#f87171"}}>JOGO CHEIO — Lista de espera ativa</span>
            </div>}
          </div>
          {isLoggedIn&&(
            <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
              {confirmed.length>0&&<div style={{background:"#141414",border:"1px solid #1ea85133",borderRadius:20,padding:"5px 12px",display:"flex",alignItems:"center",gap:5}}><div style={{width:5,height:5,borderRadius:"50%",background:"#1ea851",flexShrink:0}}/><span style={{fontSize:11,color:"#4ade80",fontWeight:700}}>{confirmed.length} confirmados</span></div>}
              {notYet&&notYet.length>0&&<div style={{background:"#1a1a0a",border:"1px solid #d4af3733",borderRadius:20,padding:"5px 12px",display:"flex",alignItems:"center",gap:5}}><div style={{width:5,height:5,borderRadius:"50%",background:"#d4af37",flexShrink:0}}/><span style={{fontSize:11,color:"#fbbf24",fontWeight:700}}>{notYet.length} sem resposta</span></div>}
              {naoVao&&naoVao.length>0&&<div style={{background:"#161314",border:"1px solid #ef444433",borderRadius:20,padding:"5px 12px",display:"flex",alignItems:"center",gap:5}}><div style={{width:5,height:5,borderRadius:"50%",background:"#ef4444",flexShrink:0}}/><span style={{fontSize:11,color:"#d6a1a1",fontWeight:700}}>{naoVao.length} não {naoVao.length===1?"vai":"vão"}</span></div>}
              {waiting.length>0&&<div style={{background:"#1a1010",border:"1px solid #dc262633",borderRadius:20,padding:"5px 12px",display:"flex",alignItems:"center",gap:5}}><div style={{width:5,height:5,borderRadius:"50%",background:"#dc2626",flexShrink:0}}/><span style={{fontSize:11,color:"#f87171",fontWeight:700}}>{waiting.length} em espera</span></div>}
              {confirmed.length>0&&<ExpandableList confirmed={confirmed} waiting={waiting} gameInfo={gameInfo}/>}
            </div>
          )}
          {isLoggedIn&&isAdmin&&<LembrarSemResposta notYet={notYet} confirmed={confirmed} gameInfo={gameInfo} maxPlayers={maxPlayers}/>}
        </>
      )}
    </div>
  );
}

// ── LANDING FEATURE ICONS ──────────────────────────────────────────────────────

// A data no telemóvel da landing estava escrita à mão ("5 de Agosto"). Em
// Setembro, a primeira coisa que um visitante via era uma data do verão
// passado — o sinal mais barato de que uma app está ao abandono. Agora
// acompanha o calendário sozinha.
const MESES_PT = ["Janeiro","Fevereiro","Março","Abril","Maio","Junho","Julho","Agosto","Setembro","Outubro","Novembro","Dezembro"];

function proximaQuarta(agora=new Date()){
  const alvo=new Date(agora);
  alvo.setHours(23,30,0,0);
  // 3 = quarta-feira. Se hoje é quarta mas o jogo já começou, salta para a seguinte.
  let dias=(3-alvo.getDay()+7)%7;
  if(dias===0&&alvo.getTime()<=agora.getTime()) dias=7;
  alvo.setDate(alvo.getDate()+dias);
  return alvo;
}

function faltaPara(alvo,agora=new Date()){
  const horas=Math.max(0,Math.floor((alvo.getTime()-agora.getTime())/3600000));
  return `${Math.floor(horas/24)}D ${horas%24}H`;
}

// Ecrãs reais da demonstração (nomes de exemplo), sem datas para não ficarem
// desatualizados. No telemóvel passa um de cada vez; no computador ficam os
// três lado a lado.
const ECRAS_APP = [
  {src:"/landing/ecra-1.png", legenda:"Cada um responde VOU ou NÃO VOU"},
  {src:"/landing/ecra-2.png", legenda:"A lista faz-se sozinha"},
  {src:"/landing/ecra-3.png", legenda:"Vês logo quem ainda não respondeu"},
];
function EcrasDaApp() {
  const [ativo,setAtivo]=useState(0);
  useEffect(()=>{
    if(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const t=setInterval(()=>setAtivo(x=>(x+1)%ECRAS_APP.length),3500);
    return ()=>clearInterval(t);
  },[]);
  return (
    <div className="ecras">
      <div className="ecras-fila">
        {ECRAS_APP.map((e,k)=>(
          <figure key={e.src} className={`ecra ${k===ativo?"ecra-ativo":""}`}>
            <div className="ecra-moldura"><img src={e.src} alt={`${e.legenda} — ecrã da app com nomes de exemplo`} width="390" height="740" loading="lazy"/></div>
            <figcaption>{e.legenda}</figcaption>
          </figure>
        ))}
      </div>
      <div className="ecras-pontos">
        {ECRAS_APP.map((e,k)=><button key={k} aria-label={`Ver ecrã ${k+1}`} className={k===ativo?"on":""} onClick={()=>setAtivo(k)}/>)}
      </div>
    </div>
  );
}

// ── LANDING VIEW ────────────────────────────────────────────────────────────
function LandingView({setView}) {
  // A barra fixa só aparece depois de os botões do topo saírem do ecrã: antes
  // disso seria o mesmo botão duas vezes.
  const [mostrarBarra,setMostrarBarra]=useState(false);
  useEffect(()=>{
    const onScroll=()=>setMostrarBarra(window.scrollY>420);
    onScroll();
    window.addEventListener("scroll",onScroll,{passive:true});
    return ()=>window.removeEventListener("scroll",onScroll);
  },[]);
  return (
    <div style={{background:"#0a0b08",minHeight:"100vh",overflowX:"hidden",position:"relative",paddingBottom:mostrarBarra?76:0}}>
      <div style={{position:"absolute",top:-120,left:"50%",transform:"translateX(-50%)",width:900,height:900,border:"2px solid rgba(212,175,55,0.35)",borderRadius:"50%",opacity:0.25,pointerEvents:"none"}}/>
      <div style={{position:"absolute",top:340,left:"50%",transform:"translateX(-50%)",width:1400,height:1400,border:"1px solid #262626",borderRadius:"50%",opacity:0.5,pointerEvents:"none"}}/>

      <div style={{position:"relative",zIndex:1}}>
        <div style={{padding:"16px 20px",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}><img src="/icon.svg" alt="" width="24" height="24"/><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:18,letterSpacing:3,color:"white"}}>HOJE HÁ <span style={{color:"#d4af37",fontWeight:400}}>JOGO</span></div></div>
          <button className="topo-entrar" onClick={()=>setView("login")}>Entrar</button>
        </div>

        {/* Hero
            Estrutura de 05/11, escolhida pelo Luís: um título que diz o que a
            app é, uma linha com a dor, uma frase a explicar e UM botão grande.
            A demonstração passa a link de texto para não competir com o botão.
            O título antigo ("Nunca mais perguntes quem joga na quarta") só
            falava a quem joga à quarta. */}
        <div style={{padding:"28px 22px 8px",textAlign:"center"}}>
          <h1 className="hero-titulo">Organiza o futebol<br/>com os teus amigos.</h1>
          <p className="hero-dor">Sem grupos intermináveis no WhatsApp.</p>
          <button className="hero-cta" onClick={()=>{marcarPasso("quer_criar_grupo");setView("criar-grupo");}}>
            ⚽ Criar o meu jogo grátis
          </button>
          {/* Subiu do fundo da página (05/11): quem já tem conta e chega pelo
              site tinha de descer tudo para encontrar onde entrar. */}
          <button className="hero-entrar" onClick={()=>setView("login")}>
            🔑 Já tenho conta: Entrar
          </button>
          <button className="hero-link" onClick={()=>setView("demo")}>
            Vê como funciona em 30 segundos →
          </button>

          <EcrasDaApp/>

          {/* Prova social honesta: números reais do grupo 37 (PRODUCT.md), com
              nomes inventados — as pessoas reais não aparecem em publicidade.
              Atualizar à mão de vez em quando (jogos, presenças, votos). */}
          <div style={{maxWidth:320,margin:"22px auto 0",background:"#141414",border:"1px solid #262626",borderRadius:14,padding:"14px 14px 12px",textAlign:"left"}}>
            <div style={{fontSize:10,letterSpacing:1.2,color:"#98a290",fontWeight:700,marginBottom:10}}>UM GRUPO REAL, ÀS QUARTAS</div>
            <div style={{display:"flex",gap:6,marginBottom:12}}>
              {[["29","jogadores"],["7","jogos"],["80","presenças"],["52","votos MVP"]].map(([n,l])=>(
                <div key={l} style={{flex:1,textAlign:"center"}}>
                  <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:"#4ade80",lineHeight:1}}>{n}</div>
                  <div style={{fontSize:10,color:"#aab3a3",marginTop:2}}>{l}</div>
                </div>
              ))}
            </div>
            <div style={{borderTop:"1px solid #262626",paddingTop:10,display:"flex",flexDirection:"column",gap:6}}>
              {[["Rui Matos","7 de 7 jogos"],["Tiago Serra","7 de 7 jogos"],["Bruno Alves","6 de 7 jogos"]].map(([nome,v],k)=>(
                <div key={nome} style={{display:"flex",alignItems:"center",gap:8,fontSize:12}}>
                  <span style={{width:18,color:"#98a290",fontWeight:800}}>{k+1}.</span>
                  <span style={{flex:1,color:"#d8d8d8"}}>{nome}</span>
                  <span style={{color:"#aab3a3"}}>{v}</span>
                </div>
              ))}
            </div>
            <div style={{fontSize:10,color:"#98a290",marginTop:9}}>Números reais · nomes inventados</div>
          </div>

          <button onClick={()=>{marcarPasso("quer_entrar_codigo");setView("entrar-convite");}} style={{marginTop:18,background:"transparent",border:"none",color:"#aab3a3",fontSize:13,fontWeight:700,cursor:"pointer",textDecoration:"underline",textUnderlineOffset:4,textDecorationColor:"#3a4034"}}>
            📲 Tenho um código de convite
          </button>

          <div style={{marginTop:16,background:"#141414",border:"1px solid #262626",borderRadius:10,padding:"10px 14px",maxWidth:320,width:"100%",margin:"16px auto 0"}}>
            <p style={{fontSize:12.5,color:"#a3a897",margin:0,lineHeight:1.55}}>
              💡 Para entrar num grupo precisas de um <strong style={{color:"#aab3a3"}}>código de convite</strong> do teu admin — via QR Code, link ou código.
            </p>
          </div>
        </div>

        {/* Funcionalidades — mostradas com ecrãs reais da app (nomes fictícios),
            em vez de seis cartões iguais com ícone e frase. */}
        <div style={{padding:"34px 22px 8px",borderTop:"1px solid #262626"}}>
          {[
            {img:"/landing/resumo.webp",w:720,h:900,titulo:"O resumo vai direto para o grupo",texto:"Resultado, MVP, equipas e mealheiro numa imagem pronta para o WhatsApp."},
            {img:"/landing/historico.webp",w:724,h:816,titulo:"Cada jogo fica registado",texto:"Quem jogou, em que equipa, quem foi à baliza e quem levou o MVP."},
          ].map((b,i)=>(
            <section key={i} style={{maxWidth:400,margin:"0 auto 34px"}}>
              <h2 style={{fontFamily:"'Bebas Neue',cursive",fontWeight:400,fontSize:30,lineHeight:1,color:"white",margin:"0 0 6px",letterSpacing:0.5}}>{b.titulo}</h2>
              <p style={{color:"#aab3a3",fontSize:13.5,lineHeight:1.5,margin:"0 0 16px"}}>{b.texto}</p>
              <img src={b.img} width={b.w} height={b.h} loading="lazy" alt={b.titulo} style={{width:"100%",height:"auto",display:"block",borderRadius:16,border:"1px solid #262626",boxShadow:"0 18px 40px -18px rgba(0,0,0,.8)"}}/>
            </section>
          ))}
          <p style={{maxWidth:400,margin:"0 auto 26px",color:"#aab3a3",fontSize:13,lineHeight:1.7,textAlign:"center"}}>
            E ainda: <b style={{color:"#e9eadf"}}>lista de espera</b>, <b style={{color:"#e9eadf"}}>convidados</b>, <b style={{color:"#e9eadf"}}>pagamentos</b>, <b style={{color:"#e9eadf"}}>equipas sorteadas</b> e <b style={{color:"#e9eadf"}}>estatísticas</b> de cada jogador.
          </p>
        </div>

        {/* Como funciona */}
        <div style={{padding:"34px 24px 48px",borderTop:"1px solid #262626"}}>
          <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:12,letterSpacing:4,color:"#aab3a3",textAlign:"center",marginBottom:22}}>COMO FUNCIONA</div>
          <div style={{display:"flex",flexDirection:"column",gap:10,maxWidth:400,margin:"0 auto"}}>
            {[
              {n:"1",text:"Crias o teu jogo em menos de 2 minutos"},
              {n:"2",text:"Partilha o código, QR Code ou link com o grupo"},
              {n:"3",text:"Todos confirmam presença, pagam e acompanham as stats"},
            ].map((s,i)=>(
              <div key={i} style={{display:"flex",alignItems:"center",gap:14,background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"13px 15px"}}>
                <div style={{width:28,height:28,flexShrink:0,background:"rgba(212,175,55,0.14)",border:"1px solid rgba(212,175,55,0.35)",borderRadius:8,display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"'Bebas Neue',cursive",fontSize:15,color:"#d4af37"}}>{s.n}</div>
                <p style={{margin:0,fontSize:12.5,color:"#aab3a3",lineHeight:1.4}}>{s.text}</p>
              </div>
            ))}
          </div>
        </div>

        {/* CTA final */}
        <div style={{textAlign:"center",padding:"38px 24px 48px",borderTop:"1px solid #262626"}}>
          <h2 style={{fontFamily:"'Bebas Neue',cursive",fontSize:30,color:"white",margin:"0 0 6px"}}>Pronto para o próximo jogo?</h2>
          <p style={{color:"#aab3a3",fontSize:13,margin:"0 0 22px"}}>Grátis, sem publicidade, sem complicações.</p>
          <button onClick={()=>{marcarPasso("quer_criar_grupo");setView("criar-grupo");}} style={{padding:"14px 32px",maxWidth:280,background:"#d4af37",border:"none",borderRadius:14,color:"#0a0b08",fontWeight:800,fontSize:14,cursor:"pointer"}}>
            ⚽ Criar o meu jogo grátis
          </button>
          {/* A seguir a este botão pedimos o nome e o telemóvel a um
              desconhecido. É o momento exato em que faz falta poder ver quem
              está do outro lado e o que acontece aos dados. */}
          <div style={{marginTop:26,fontSize:11.5,color:"#98a290"}}>
            <a href="/guias/" style={{color:"#aab3a3",textDecoration:"underline"}}>Guias</a>
            <span style={{margin:"0 8px"}}>·</span>
            <a href="/guias/sortear-equipas/" style={{color:"#aab3a3",textDecoration:"underline"}}>Sortear equipas</a>
            <span style={{margin:"0 8px"}}>·</span>
            <a href="/privacidade" style={{color:"#aab3a3",textDecoration:"underline"}}>Política de Privacidade</a>
            <span style={{margin:"0 8px"}}>·</span>
            Sem publicidade. Não vendemos os teus dados.
          </div>
        </div>
      </div>
      {mostrarBarra&&(
        <div style={{position:"fixed",left:0,right:0,bottom:0,zIndex:50,background:"rgba(10,11,8,0.96)",borderTop:"1px solid #262626",padding:"10px 16px calc(10px + env(safe-area-inset-bottom))",display:"flex",gap:8,justifyContent:"center"}}>
          <button onClick={()=>{marcarPasso("clicou_barra");marcarPasso("quer_criar_grupo");setView("criar-grupo");}} style={{flex:"1.4 1 0",maxWidth:230,padding:"13px 10px",background:"#d4af37",border:"none",borderRadius:12,color:"#0a0b08",fontWeight:800,fontSize:13,whiteSpace:"nowrap",cursor:"pointer"}}>⚽ Criar o meu jogo grátis</button>
          <button onClick={()=>setView("demo")} style={{flex:"1 1 0",maxWidth:160,padding:"13px 10px",background:"#141414",border:"1px solid #2e3324",borderRadius:12,color:"white",fontWeight:700,fontSize:13,cursor:"pointer"}}>Vê como funciona</button>
        </div>
      )}
    </div>
  );
}

// ── LOGIN VIEW — página limpa ─────────────────────────────────────────────────
function LoginView({onLogin, showToast, setView}) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw]     = useState(false);
  const [loading, setLoading]   = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [showReset, setShowReset]         = useState(false);
  const [resetUsername, setResetUsername] = useState("");
  const [resetLoading, setResetLoading]   = useState(false);
  const [resetDone, setResetDone]         = useState(null); // {mode:"admin"|"self", delivered}

  const handleSubmit = async() => {
    if(!username.trim()||!password.trim()) return;
    setLoading(true);
    const ok = await onLogin(normalizeUsername(username), password);
    setLoading(false);
    if(!ok){ showToast("Utilizador ou password incorretos!","err"); setPassword(""); }
  };

  const handleGoogle = async() => {
    setGoogleLoading(true);
    const{error}=await supabase.auth.signInWithOAuth({provider:"google",options:{redirectTo:window.location.origin}});
    if(error){ showToast("Erro ao ligar ao Google","err"); setGoogleLoading(false); }
  };

  const handleRequestReset = async() => {
    if(!resetUsername.trim()){ showToast("Insere o teu utilizador","err"); return; }
    setResetLoading(true);
    const result = await callRequestPasswordReset(normalizeUsername(resetUsername));
    setResetLoading(false);
    if(result?.error){ showToast(result.error,"err"); return; }
    setResetDone({mode:result.mode||"admin", delivered:result.delivered!==false});
  };

  return (
    <div style={{background:"#0a0b08",minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:"24px",position:"relative",overflow:"hidden"}}>
      <div style={{position:"absolute",top:-160,left:"50%",transform:"translateX(-50%)",width:760,height:760,border:"2px solid rgba(212,175,55,0.28)",borderRadius:"50%",opacity:0.3,pointerEvents:"none"}}/>
      <div style={{position:"absolute",bottom:-260,left:"50%",transform:"translateX(-50%)",width:900,height:900,border:"1px solid #262626",borderRadius:"50%",opacity:0.5,pointerEvents:"none"}}/>
      <div style={{textAlign:"center",marginBottom:28,position:"relative"}}>
        <div style={{fontSize:20,fontWeight:500,color:"white",letterSpacing:1}}>HOJE HÁ</div>
        <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:48,color:"#d4af37",letterSpacing:3,lineHeight:1}}>JOGO</div>
      </div>
      <div style={{width:"100%",maxWidth:360,background:"#141414",border:"1px solid #262626",borderRadius:16,padding:"24px",display:"flex",flexDirection:"column",gap:14,position:"relative"}}>
        <div style={{fontSize:14,fontWeight:700,color:"white",textAlign:"center",marginBottom:4}}>Iniciar sessão</div>
        <div>
          <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.5}}>UTILIZADOR OU TELEMÓVEL</label>
          <input className="text-input" placeholder="O teu utilizador..." value={username} onChange={e=>setUsername(e.target.value)} onKeyDown={e=>e.key==="Enter"&&handleSubmit()} autoCapitalize="none" autoFocus/>
        </div>
        <div>
          <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.5}}>PASSWORD</label>
          <div style={{position:"relative",display:"flex",alignItems:"center"}}>
            <input className="text-input" type={showPw?"text":"password"} placeholder="••••••" value={password} onChange={e=>setPassword(e.target.value)} onKeyDown={e=>e.key==="Enter"&&handleSubmit()} style={{paddingRight:44}}/>
            <button type="button" onClick={()=>setShowPw(v=>!v)} style={{position:"absolute",right:12,background:"transparent",border:"none",color:"#aab3a3",cursor:"pointer",display:"flex",alignItems:"center"}}>
              <Icon name={showPw?"eyeoff":"eye"} size={16}/>
            </button>
          </div>
        </div>
        <button className="btn-big" style={{marginBottom:0,marginTop:4,background:"linear-gradient(180deg,#2fd66b,#1ea851)",color:"#04240f"}} onClick={handleSubmit} disabled={loading}>
          {loading?"A entrar...":"ENTRAR →"}
        </button>

        {!showReset ? (
          <button type="button" onClick={()=>{setShowReset(true);setResetUsername(username);}} style={{background:"transparent",border:"none",color:"#aab3a3",fontSize:12,cursor:"pointer",textDecoration:"underline",margin:"-2px auto 0"}}>
            Esqueceste-te da password?
          </button>
        ) : resetDone ? (
          resetDone.mode==="admin" ? (
            <div style={{background:"rgba(30,168,81,0.1)",border:"1px solid #1ea851",borderRadius:10,padding:"10px 12px",fontSize:12,color:"#4ade80",lineHeight:1.5,textAlign:"center"}}>
              Pedido enviado! O admin do teu grupo vai definir uma password nova e envia-ta.
            </div>
          ) : resetDone.delivered ? (
            <div style={{background:"rgba(30,168,81,0.1)",border:"1px solid #1ea851",borderRadius:10,padding:"10px 12px",fontSize:12,color:"#4ade80",lineHeight:1.5,textAlign:"center"}}>
              Enviámos uma notificação para o teu telemóvel com um link para escolheres uma password nova. Expira em 30 minutos.
            </div>
          ) : (
            // Ninguém acima para repor a password e sem forma de chegar ao
            // aparelho: dizer a verdade em vez de deixar a pessoa à espera.
            <div style={{background:"rgba(212,175,55,0.1)",border:"1px solid #d4af37",borderRadius:10,padding:"10px 12px",fontSize:12,color:"#d4af37",lineHeight:1.5,textAlign:"center"}}>
              Não há mais nenhum admin no teu grupo que possa repor a tua password, e não conseguimos enviar-te a notificação (as notificações podem estar desligadas neste telemóvel).<br/><br/>
              Escreve para <strong>hojehajogo@gmail.com</strong> a partir do teu email e tratamos disso.
            </div>
          )
        ) : (
          <div style={{display:"flex",flexDirection:"column",gap:8,background:"#0f0f0f",border:"1px solid #262626",borderRadius:12,padding:12}}>
            <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,letterSpacing:0.5}}>O TEU UTILIZADOR</label>
            <input className="text-input" placeholder="O teu utilizador..." value={resetUsername} onChange={e=>setResetUsername(e.target.value)} onKeyDown={e=>e.key==="Enter"&&handleRequestReset()} autoCapitalize="none"/>
            <div style={{display:"flex",gap:8}}>
              <button type="button" className="btn-primary" style={{flex:1,justifyContent:"center"}} onClick={handleRequestReset} disabled={resetLoading}>
                {resetLoading?"A enviar...":"Pedir nova password"}
              </button>
              <button type="button" className="icon-ghost" onClick={()=>setShowReset(false)}><Icon name="x" size={16}/></button>
            </div>
          </div>
        )}

        <div style={{display:"flex",alignItems:"center",gap:10,margin:"2px 0"}}>
          <div style={{flex:1,height:1,background:"#262626"}}/>
          <span style={{color:"#98a290",fontSize:11}}>ou</span>
          <div style={{flex:1,height:1,background:"#262626"}}/>
        </div>
        <button type="button" onClick={handleGoogle} disabled={googleLoading} style={{display:"flex",alignItems:"center",justifyContent:"center",gap:10,background:"#1b1e14",border:"1px solid #2e3322",borderRadius:12,padding:"13px",color:"#f4f2e8",fontWeight:700,fontSize:14,cursor:"pointer"}}>
          <svg width="18" height="18" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.611,20.083H42V20H24v8h11.303c-1.649,4.657-6.08,8-11.303,8c-6.627,0-12-5.373-12-12c0-6.627,5.373-12,12-12c3.059,0,5.842,1.154,7.961,3.039l5.657-5.657C34.046,6.053,29.268,4,24,4C12.955,4,4,12.955,4,24c0,11.045,8.955,20,20,20c11.045,0,20-8.955,20-20C44,22.659,43.862,21.35,43.611,20.083z"/><path fill="#FF3D00" d="M6.306,14.691l6.571,4.819C14.655,15.108,18.961,12,24,12c3.059,0,5.842,1.154,7.961,3.039l5.657-5.657C34.046,6.053,29.268,4,24,4C16.318,4,9.656,8.337,6.306,14.691z"/><path fill="#4CAF50" d="M24,44c5.166,0,9.86-1.977,13.409-5.192l-6.19-5.238C29.211,35.091,26.715,36,24,36c-5.202,0-9.619-3.317-11.283-7.946l-6.522,5.025C9.505,39.556,16.227,44,24,44z"/><path fill="#1976D2" d="M43.611,20.083H42V20H24v8h11.303c-0.792,2.237-2.231,4.166-4.087,5.571c0.001-0.001,0.002-0.001,0.003-0.002l6.19,5.238C36.971,39.205,44,34,44,24C44,22.659,43.862,21.35,43.611,20.083z"/></svg>
          {googleLoading?"A ligar...":"Continuar com Google"}
        </button>
      </div>
      <button onClick={()=>setView("landing")} style={{marginTop:20,background:"transparent",border:"none",color:"#98a290",fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",gap:6,position:"relative"}}>
        <Icon name="left" size={14}/> Voltar
      </button>
    </div>
  );
}

// ── REPOR PASSWORD (link de uso único) ────────────────────────────────────────
function ReporPasswordView({token, setView, showToast}) {
  const [pw1, setPw1]       = useState("");
  const [pw2, setPw2]       = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone]     = useState(null); // {username}

  const submit = async() => {
    // Limpar antes de comparar: se o teclado meter um espaço só num dos campos,
    // a pessoa vê duas passwords iguais e a app diz que não coincidem.
    const limpa1=limparPassword(pw1), limpa2=limparPassword(pw2);
    if(limpa1.length<4){ showToast("A password tem de ter pelo menos 4 caracteres","err"); return; }
    if(limpa1!==limpa2){ showToast("As passwords não coincidem","err"); return; }
    setLoading(true);
    const result = await callResetPassword(token, limpa1);
    setLoading(false);
    if(result?.error){ showToast(result.error,"err"); return; }
    // Limpar o token do URL para não ficar no histórico do browser
    try{ window.history.replaceState({}, "", window.location.pathname); }catch(e){}
    setDone({username:result.username||null});
  };

  const shell = (children) => (
    <div style={{background:"#0a0b08",minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:24,textAlign:"center"}}>
      <div style={{width:"100%",maxWidth:340}}>{children}</div>
    </div>
  );

  if(done) return shell(<>
    <div style={{fontSize:56,marginBottom:16}}>✅</div>
    <div style={{color:"white",fontSize:20,fontWeight:800,marginBottom:10}}>Password alterada!</div>
    <p style={{color:"#aab3a3",fontSize:13,lineHeight:1.6,marginBottom:24}}>
      {done.username?<>Já podes entrar com <strong style={{color:"#d4af37"}}>{done.username}</strong> e a password nova.</>:"Já podes entrar com a password nova."}
    </p>
    <button className="btn-big" style={{background:"linear-gradient(180deg,#2fd66b,#1ea851)",color:"#04240f"}} onClick={()=>setView("login")}>ENTRAR →</button>
  </>);

  return shell(<>
    <div style={{fontSize:48,marginBottom:12}}>🔑</div>
    <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"white",letterSpacing:1,marginBottom:8}}>NOVA PASSWORD</div>
    <p style={{color:"#aab3a3",fontSize:13,lineHeight:1.6,marginBottom:20}}>Escolhe a password que vais passar a usar para entrar.</p>
    <div style={{background:"#141414",border:"1px solid #262626",borderRadius:16,padding:20,textAlign:"left"}}>
      <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.5}}>NOVA PASSWORD</label>
      <input className="text-input" type="password" value={pw1} onChange={e=>setPw1(e.target.value)} placeholder="••••••" style={{marginBottom:14}} autoFocus/>
      <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.5}}>REPETIR</label>
      <input className="text-input" type="password" value={pw2} onChange={e=>setPw2(e.target.value)} onKeyDown={e=>e.key==="Enter"&&submit()} placeholder="••••••" style={{marginBottom:18}}/>
      <button className="btn-big" style={{marginBottom:0,background:"linear-gradient(180deg,#2fd66b,#1ea851)",color:"#04240f"}} onClick={submit} disabled={loading}>
        {loading?"A guardar...":"GUARDAR PASSWORD"}
      </button>
    </div>
    <button onClick={()=>setView("landing")} style={{marginTop:18,background:"transparent",border:"none",color:"#98a290",fontSize:13,cursor:"pointer"}}>Cancelar</button>
  </>);
}


// ── DEMONSTRAÇÃO ────────────────────────────────────────────────────────────
//
// Quem chega de um post nunca viu a app e não tem convite de ninguém. Os dois
// caminhos que a página de entrada oferecia pediam-lhe o passo mais pesado que
// existe (mudar o grupo todo) ou uma coisa que ela não tem (um código). Em 28
// dias, de 136 chegadas a frio, 3 tocaram num botão e nenhuma criou conta.
//
// Isto é o terceiro caminho: ver antes de decidir. Não há aqui base de dados
// nem sessão — é tudo estado local. A pessoa toca em VOU e vê a lista
// mexer-se, que é o momento em que se percebe para que serve a app. Nada do
// que ela faça aqui sai deste ecrã.
function DemoView({setView, showToast}) {
  const OUTROS = [
    {nome:"Rui Martins",   ini:"RM", cor:"#1ea851", estado:"vai"},
    {nome:"Tiago Sousa",   ini:"TS", cor:"#b45309", estado:"vai"},
    {nome:"Bruno Alves",   ini:"BA", cor:"#4338ca", estado:"vai"},
    {nome:"André Costa",   ini:"AC", cor:"#0891b2", estado:"vai"},
    {nome:"Pedro Nunes",   ini:"PN", cor:"#7c3aed", estado:"vai"},
    {nome:"Miguel Ferreira",ini:"MF",cor:"#b91c1c", estado:"vai"},
    {nome:"João Pires",    ini:"JP", cor:"#0d9488", estado:"vai"},
    {nome:"Nuno Dias",     ini:"ND", cor:"#c2410c", estado:"vai"},
    {nome:"Hugo Ramos",    ini:"HR", cor:"#4f46e5", estado:"sem"},
    {nome:"Diogo Leal",    ini:"DL", cor:"#0369a1", estado:"sem"},
    {nome:"Ricardo Sá",    ini:"RS", cor:"#a16207", estado:"sem"},
    {nome:"Paulo Moreira", ini:"PM", cor:"#15803d", estado:"nao"},
  ];
  const MAX = 12;
  // A data era fixa ("1 de Outubro") e ficou no passado: quem abria a
  // demonstração via um jogo de há um mês. Agora é sempre a próxima quarta.
  const jogoDemo = proximaQuarta();

  const [euVou, setEuVou] = useState(null);   // null = ainda não respondeu
  const [respondeu, setRespondeu] = useState(false);

  // O botão que traz aqui está lá em baixo na página de entrada, e a vista
  // nova herdava essa posição de scroll: a pessoa aterrava a meio da lista e
  // perdia a contagem decrescente e o 8/12, que é o que a veio ver.
  useEffect(()=>{ window.scrollTo(0,0); marcarPasso("viu_demo"); },[]);

  const vaoOutros = OUTROS.filter(p=>p.estado==="vai").length;
  const confirmados = vaoOutros + (euVou==="vai" ? 1 : 0);
  const semResposta = OUTROS.filter(p=>p.estado==="sem").length + (euVou===null ? 1 : 0);

  function responder(resposta) {
    setEuVou(resposta);
    if(!respondeu){ setRespondeu(true); marcarPasso("demo_respondeu"); }
    showToast(resposta==="vai" ? "Estás dentro! ⚽" : "Ficas de fora desta vez", resposta==="vai" ? "success" : "warn");
  }

  // A pessoa aparece na lista onde a sua resposta a põe, como no ecrã real.
  const lista = [
    ...OUTROS.filter(p=>p.estado==="vai"),
    ...(euVou==="vai" ? [{nome:"Tu",ini:"TU",cor:"#d4af37",estado:"vai",euSou:true}] : []),
    ...(euVou===null ? [{nome:"Tu",ini:"TU",cor:"#d4af37",estado:"sem",euSou:true}] : []),
    ...OUTROS.filter(p=>p.estado==="sem"),
    ...(euVou==="nao" ? [{nome:"Tu",ini:"TU",cor:"#d4af37",estado:"nao",euSou:true}] : []),
    ...OUTROS.filter(p=>p.estado==="nao"),
  ];
  const corEstado = {vai:"#4ade80", sem:"#fbbf24", nao:"#98a290"};
  const isoDemo=`${jogoDemo.getFullYear()}-${String(jogoDemo.getMonth()+1).padStart(2,"0")}-${String(jogoDemo.getDate()).padStart(2,"0")}`;
  const gameDemo={date:isoDemo,time:"22:30",location:"Pavilhão Municipal",app_name:"Futebolada de Quarta-Feira",group_id:null};
  const comoJogador=(p,i)=>({id:-(i+1),name:p.nome,avatar_color:p.cor,status:p.estado==="vai"?"in":p.estado==="nao"?"nao_vou":"out"});
  const confirmadosLista=lista.filter(p=>p.estado==="vai").map(comoJogador);
  const semRespostaLista=lista.filter(p=>p.estado==="sem").map(comoJogador);
  const naoVaoLista=lista.filter(p=>p.estado==="nao").map(comoJogador);
  const textoEstado = {vai:"✓ vai", sem:"sem resposta", nao:"não vai"};

  return (
    <div style={{background:"#0a0b08",minHeight:"100vh",paddingBottom:40}}>
      {/* Dizer sempre o que isto é. Uma demonstração que se faz passar pela app
          a sério engana, e quem descobre depois deixa de confiar. */}
      <div style={{position:"sticky",top:0,zIndex:5,background:"#141414",borderBottom:"1px solid #262626",padding:"10px 16px",display:"flex",alignItems:"center",justifyContent:"space-between",gap:10}}>
        <div style={{fontSize:11,color:"#aab3a3",fontWeight:700,letterSpacing:0.3}}>
          Grupo de exemplo — nada do que fizeres aqui é guardado
        </div>
        <button onClick={()=>setView("landing")} style={{background:"transparent",border:"none",color:"#aab3a3",fontSize:20,lineHeight:1,cursor:"pointer",padding:"0 2px",flexShrink:0}} aria-label="Sair da demonstração">×</button>
      </div>

      {/* Desde 13/12 a demonstração usa as mesmas peças do ecrã real do
          jogador (cabeçalho do jogo, banner, botões, lista, barra de baixo),
          para ficar igual ao que a pessoa vai encontrar na app. */}
      <FieldHeader gameInfo={gameDemo} cdStr={countdown(gameDemo.date,gameDemo.time)} confirmed={confirmadosLista} notYet={semRespostaLista} naoVao={naoVaoLista} waiting={[]} viewingDate={null} setViewingDate={()=>{}} historyGame={null} isViewingHistory={false} effectiveDate={gameDemo.date} attendance={[]} maxPlayers={MAX}/>
      <div className="body" style={{paddingBottom:90}}>
        <div className="topbar"><span className="topbar-name">Olá, <strong>Tu</strong></span></div>
        <div className={`status-banner sb-${euVou==="vai"?"in":euVou==="nao"?"nao":"out"}`}>
          <span className="sb-icon">{euVou==="vai"?"✅":euVou==="nao"?"❌":"⚽"}</span>
          <div><div className="sb-title">{euVou==="vai"?"Confirmado!":euVou==="nao"?"Disseste que não vais":"Ainda não respondeste"}</div><div className="sb-sub">{euVou==="vai"?"Estás dentro":euVou==="nao"?"Se mudares de ideias, ainda vais a tempo":`${MAX-confirmados} vagas`}</div></div>
        </div>
        {euVou==="vai"?(
          <button className="btn-big btn-red" onClick={()=>responder("nao")} style={{marginBottom:14}}>
            <Icon name="x" size={18}/> NÃO VOU
          </button>
        ):euVou==="nao"?(
          <button className="btn-big btn-green" onClick={()=>responder("vai")} style={{marginBottom:14}}>
            <Icon name="check" size={18}/> VOU
          </button>
        ):(
          <div style={{display:"flex",gap:8,marginBottom:14}}>
            <button className="btn-big btn-green" onClick={()=>responder("vai")} style={{flex:1,marginBottom:0}}>
              <Icon name="check" size={18}/> VOU
            </button>
            <button className="btn-big btn-nao" onClick={()=>responder("nao")} style={{flex:1,marginBottom:0}}>
              <Icon name="x" size={18}/> NÃO VOU
            </button>
          </div>
        )}

        {euVou===null&&<p style={{fontSize:12,color:"#aab3a3",margin:"-4px 0 14px",textAlign:"center",lineHeight:1.5}}>Se não vais, diz que <strong style={{color:"#f0f0f0"}}>não vais</strong> — o grupo conta contigo para saber quantos somos.</p>}
        <div style={{display:"flex",gap:8,marginBottom:14}}>
          {["💬 Chat","📰 Jornal da semana"].map(t=><button key={t} onClick={()=>showToast("Na demonstração só o ecrã do jogo funciona","warn")} style={{flex:1,padding:"10px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontSize:13,fontWeight:700,cursor:"pointer"}}>{t}</button>)}
        </div>
        <ExpandableCard title={`📋 LISTA DO JOGO (${confirmados})`} defaultOpen={true}>
        <div style={{background:"#141414",border:"1px solid #262626",borderRadius:12,overflow:"hidden",marginBottom:0}}>
          {lista.map((p,i)=>(
            <div key={p.nome} style={{display:"flex",alignItems:"center",gap:10,padding:"9px 12px",borderTop:i===0?"none":"1px solid #262626",background:p.euSou?"rgba(212,175,55,0.06)":"transparent"}}>
              <div style={{width:26,height:26,borderRadius:"50%",background:p.cor,color:p.euSou?"#0a0b08":"white",fontSize:9.5,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,opacity:p.estado==="sem"?0.55:1}}>{p.ini}</div>
              <div style={{fontSize:13,color:p.estado==="sem"?"#aab3a3":"#d8dbd2",flex:1,fontWeight:p.euSou?800:400,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{p.nome}</div>
              <div style={{fontSize:11,fontWeight:800,color:corEstado[p.estado],whiteSpace:"nowrap"}}>{textoEstado[p.estado]}</div>
            </div>
          ))}
        </div>
        </ExpandableCard>
        {/* Só depois de responder é que se convida a pessoa a avançar. Pedir-lhe
            o grupo todo antes de ela perceber o que isto faz é o erro que nos
            trouxe aqui. */}
        {respondeu&&(
          <div style={{background:"rgba(212,175,55,0.07)",border:"1px solid rgba(212,175,55,0.35)",borderRadius:14,padding:16,animation:"fadeIn 0.4s ease"}}>
            <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:"white",letterSpacing:0.5,lineHeight:1.1}}>
              É assim <span style={{color:"#d4af37"}}>no teu grupo.</span>
            </div>
            <div style={{fontSize:12.5,color:"#aab3a3",margin:"8px 0 14px",lineHeight:1.55}}>
              Cada um responde no telemóvel, a lista faz-se sozinha e, a quem se esquece, é a app que pergunta. Tu deixas de andar atrás de ninguém.
            </div>
            <button onClick={()=>{marcarPasso("quer_criar_grupo");setView("criar-grupo");}} style={{width:"100%",padding:15,background:"#d4af37",border:"none",borderRadius:14,color:"#0a0b08",fontWeight:800,fontSize:15,cursor:"pointer",marginBottom:8}}>
              ⚽ Criar o meu grupo grátis
            </button>
            <button onClick={()=>{marcarPasso("quer_entrar_codigo");setView("entrar-convite");}} style={{width:"100%",padding:13,background:"transparent",border:"1px solid #262626",borderRadius:14,color:"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer"}}>
              Já tenho um código de convite
            </button>
          </div>
        )}
      </div>
      <BottomNav view="player" setView={()=>showToast("Na demonstração só o ecrã do jogo funciona","warn")} isAdmin={false}/>
    </div>
  );
}


// ── CRIAR GRUPO VIEW ────────────────────────────────────────────────────────
function CriarGrupoView({setView, showToast, onLogin, reloadAll, onCriado}) {
  const [step, setStep]               = useState(()=>{
    // Se já há um código pendente no localStorage, ir direto para passo 3
    return localStorage.getItem("hhb_pending_code") ? 3 : 1;
  });
  const [groupName, setGroupName]     = useState(()=>localStorage.getItem("hhb_pending_group")||"");
  const [sportType, setSportType]     = useState("futsal");
  const [location, setLocation]       = useState("");
  const [time, setTime]               = useState("22:30");
  const [cost, setCost]               = useState("3");
  const [adminName, setAdminName]     = useState("");
  const [adminUsername, setAdminUsername] = useState("");
  const [adminPassword, setAdminPassword] = useState("");
  const [adminPhone, setAdminPhone]   = useState("");
  const [adminEmail, setAdminEmail]   = useState("");
  const [maisOpcoes, setMaisOpcoes]   = useState(false);
  // Medição: a pessoa chegou a escrever o nome, ou desistiu sem tentar?
  const escreveuNome = useRef(false);
  const [loading, setLoading]         = useState(false);
  const [inviteCode, setInviteCode]   = useState(()=>localStorage.getItem("hhb_pending_code")||"");
  const [createdGroup, setCreatedGroup] = useState(()=>{
    const c=localStorage.getItem("hhb_pending_group_data");
    return c?JSON.parse(c):null;
  });
  const [copied, setCopied]           = useState(false);

  const generateCode = async() => {
    const chars="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    // Só um "código inválido" prova que o código está livre. Qualquer outro
    // erro — rede em baixo, ou o limite de tentativas a responder 429 — era
    // lido como "livre" e devolvia um código que nunca chegou a ser verificado.
    // O índice único na base de dados apanhava-o depois, mas com um erro a
    // dizer outra coisa qualquer a quem estava a criar o grupo.
    for(let tentativa=0; tentativa<8; tentativa++){
      let code="HHJ-";
      for(let i=0;i<4;i++) code+=chars[Math.floor(Math.random()*chars.length)];
      const check=await callVerifyInvite(code);
      if(!check) throw new Error("Não foi possível verificar o código. Verifica a ligação e tenta outra vez.");
      if(check.group) continue;            // já está ocupado, tenta outro
      if(check.error==="Código inválido ou expirado.") return code;  // livre
      throw new Error(check.error||"Não foi possível gerar o código do grupo.");
    }
    throw new Error("Não foi possível gerar um código livre. Tenta outra vez.");
  };

  const handleCreate = async() => {
    if(!groupName.trim()||!adminName.trim()||!adminUsername.trim()||!adminPassword.trim()){
      showToast("Preenche todos os campos obrigatórios","err"); return;
    }
    setLoading(true);
    try {
      // O código de convite é pedido ao mesmo tempo que a conta é criada, em
      // vez de antes: era mais de um segundo de espera à frente de tudo.
      const codigoP=generateCode(); codigoP.catch(()=>{});
      // A conta do admin é criada ANTES do grupo. Ao contrário, se o registo
      // falhasse (username já usado, por exemplo) ficava um grupo sem dono na
      // base de dados, com o código de convite gasto, a cada tentativa.
      const color=AVATAR_COLORS[Math.floor(Math.random()*AVATAR_COLORS.length)];
      const utilizador=normalizeUsername(adminUsername);
      let regResult=await callRegister({name:adminName.trim(),username:utilizador,password:adminPassword,phone:adminPhone||null,email:adminEmail||null,avatar_color:color,group_id:null});
      // Se o nome de utilizador já existe, pode ser de uma tentativa anterior
      // que criou a conta e falhou a seguir, no grupo — e aí a conta é da
      // própria pessoa. Antes isto era um beco sem saída: a app respondia "já
      // está ocupado" (pela conta dela!) e ela nunca mais conseguia criar o
      // grupo com aquele utilizador. Se a password bater certo, é mesmo ela, e
      // continuamos de onde ficou em vez de a mandar inventar outro nome.
      if(regResult?.error && !regResult.player){
        const login=await callLogin(utilizador, adminPassword, null);
        if(login?.player) regResult={player:login.player, session:login.session};
        else throw new Error(regResult.error);
      }
      const player=regResult.player;
      marcarPasso("conta_criada");
      await establishSession(regResult.session);
      const code=await codigoP;
      const{data:group,error:ge}=await supabase.from("groups").insert({name:groupName.trim(),location:location.trim(),time,cost_per_player:Number(cost),invite_code:code,sport_type:sportType,max_players:sportConfig(sportType).defaultMaxPlayers,rent_per_game:0}).select().single();
      if(ge) throw ge;
      // A inscrição no grupo vem PRIMEIRO, e não a seguir. É ela que faz de
      // quem cria o grupo o admin dele, e há um trigger na base de dados que só
      // deixa mexer no players.group_id a quem já seja admin do grupo. Pela
      // ordem antiga, a linha de cima era recusada em silêncio (o erro nem era
      // lido) e o grupo ficava a funcionar com o players.group_id a null — foi
      // o que aconteceu aos dois grupos mais recentes.
      const{error:pgErr}=await supabase.from("player_groups").upsert({player_id:player.id,group_id:group.id,is_admin:true},{onConflict:"player_id,group_id"});
      if(pgErr) throw pgErr;
      // players.is_admin também tem de ficar true — é esta coluna (e não a
      // de player_groups) que decide, no próximo login, se a pessoa vai
      // parar à vista de Admin ou à de Jogador. Faltava aqui, e por isso
      // quem criava um grupo via "Criar grupo" recarregava a página e
      // caía na vista de Jogador, sem perceber porquê.
      const nw=()=>{const d=new Date();const day=d.getDay();const diff=(3-day+7)%7||7;d.setDate(d.getDate()+diff);return toDateStr(d);};
      // As duas escritas não dependem uma da outra: seguem juntas.
      const[{error:pgIdErr}]=await Promise.all([
        supabase.from("players").update({group_id:group.id,is_admin:true}).eq("id",player.id),
        supabase.from("game_info").insert({location:location.trim()||"A definir",date:nw(),time,app_name:groupName.trim(),cost_per_player:Number(cost),group_id:group.id}),
      ]);
      if(pgIdErr) throw pgIdErr;
      // Espera-se pelo registo (no máximo 1 s) antes de recarregar a página.
      // Sem isto o recarregamento cancelava o pedido a meio e o grupo criado
      // não aparecia na medição — foi o que aconteceu ao segundo grupo de 13/11.
      await Promise.race([marcarPasso("grupo_criado"),new Promise(r=>setTimeout(r,1000))]);
      localStorage.setItem("hhb_session",JSON.stringify({playerId:player.id,groupId:group.id}));
      localStorage.setItem("hhb_new_group_code",code);
      // Os primeiros passos (dia, hora, local, convite) aparecem uma vez,
      // logo a seguir a criar — o formulário de criação já só pede o nome.
      localStorage.setItem("hhb_primeiros_passos",String(group.id));
      // Entra direto. Se alguma coisa falhar aí, recarrega como antes: a
      // sessão já está guardada e a app abre no jogo.
      try{ await onCriado(player,group.id); }
      catch(e){ window.location.reload(); }
    } catch(e) {
      marcarPasso("criar_erro");
      showToast("Erro ao criar grupo: "+e.message,"err");
      setLoading(false);
    }
  };



  const handleCopy = () => {
    navigator.clipboard.writeText(inviteCode).then(()=>{ setCopied(true); setTimeout(()=>setCopied(false),2000); showToast("Código copiado ✓"); });
  };

  const handleEnterApp = async() => {
    if(!createdGroup) return;
    setLoading(true);
    try {
      const{data:player}=await supabase.from("players").select(PLAYER_COLS).eq("username",createdGroup.adminUsername).eq("group_id",createdGroup.id).single();
      if(!player){ showToast("Erro ao entrar. Faz login manualmente.","err"); setLoading(false); return; }
      // Guardar sessão + código para mostrar após reload
      localStorage.setItem("hhb_session",JSON.stringify({playerId:player.id,groupId:player.group_id}));
      localStorage.setItem("hhb_new_group_code",inviteCode);
      // Limpar dados temporários
      localStorage.removeItem("hhb_pending_code");
      localStorage.removeItem("hhb_pending_group");
      localStorage.removeItem("hhb_pending_group_data");
      window.location.reload();
    } catch(e) {
      showToast("Erro ao entrar","err");
      setLoading(false);
    }
  };

  // Passo 3 — sucesso. O código aparece AQUI, e o convite é o botão principal.
  //
  // Antes este ecrã escondia o código e dizia "entra na app para o veres". Era
  // desperdiçar o único momento em que se tem a atenção garantida de quem
  // acabou de criar o grupo: sozinho, um grupo não serve para nada, e quanto
  // mais passos houver entre criar e convidar, mais gente fica pelo caminho.
  if(step===3) return (
    <div style={{background:"#0a0b08",minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:"24px",textAlign:"center"}}>
      <div style={{fontSize:56,marginBottom:14}}>🎉</div>
      <div style={{color:"white",fontSize:22,fontWeight:800,marginBottom:6}}>Grupo criado!</div>
      <div style={{color:"#aab3a3",fontSize:14,lineHeight:1.6,maxWidth:320,marginBottom:24}}>
        Falta o mais importante: <strong style={{color:"#d4af37"}}>chamar a malta</strong>.
      </div>

      <div style={{width:"100%",maxWidth:340,background:"#141414",border:"2px solid #d4af37",borderRadius:16,padding:"18px 16px",marginBottom:16}}>
        <div style={{fontSize:11,fontWeight:700,color:"#aab3a3",letterSpacing:2,marginBottom:6}}>CÓDIGO DO GRUPO</div>
        <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:44,color:"#d4af37",letterSpacing:8,marginBottom:14}}>{inviteCode}</div>
        <BotaoWhatsApp code={inviteCode} groupName={groupName} style={{marginBottom:8}}/>
        <button onClick={()=>{navigator.clipboard.writeText(inviteMessage(inviteCode,groupName)).then(()=>{setCopied(true);setTimeout(()=>setCopied(false),2000);showToast("Convite copiado ✓");});}} style={{width:"100%",padding:"12px",background:"transparent",border:"1px solid #262626",borderRadius:12,color:"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer"}}>
          {copied?"Copiado ✓":"Copiar convite"}
        </button>
      </div>

      {/* Discreto de propósito: o verde forte fica reservado ao convite, senão
          os dois botões competem e o olho não sabe qual é o principal. */}
      <button onClick={handleEnterApp} disabled={loading} style={{width:"100%",maxWidth:340,padding:"15px",background:"transparent",border:"1px solid #262626",borderRadius:12,color:"#aab3a3",fontWeight:700,fontSize:14,cursor:"pointer"}}>
        {loading?"A entrar...":"Entrar na app →"}
      </button>
      <div style={{color:"#98a290",fontSize:11.5,marginTop:12,maxWidth:300,lineHeight:1.5}}>
        O código fica sempre disponível dentro da app.
      </div>
    </div>
  );

  const continuarPasso1=()=>{
    if(!groupName.trim()){ showToast("Escreve o nome do teu jogo","err"); return; }
    marcarPasso("criar_passo2");
    setStep(2);
  };
  const fieldLabel={color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.3};
  const greenBtn={background:"linear-gradient(180deg,#2fd66b,#1ea851)",color:"#04240f",border:"none"};
  return (
    <div style={{background:"#0a0b08",minHeight:"100vh"}}>
      <div style={{background:"#141414",padding:"16px 20px",borderBottom:"1px solid #262626",display:"flex",alignItems:"center",gap:10}}>
        <button onClick={()=>step===1?setView("landing"):setStep(1)} style={{background:"transparent",border:"none",color:"white",cursor:"pointer",padding:4}}><Icon name="left" size={18}/></button>
        <span style={{color:"white",fontWeight:700,fontSize:16}}>Criar o meu jogo</span>
        <span style={{color:"#98a290",fontSize:12,marginLeft:"auto"}}>Passo {step}/2</span>
      </div>
      <div style={{padding:"24px 20px",maxWidth:440,margin:"0 auto"}}>
        {/* Passo 1 com uma só pergunta (08/11). Tinha cinco campos — nome,
            tipo de jogo, local, hora e preço — e o "Continuar" ficava abaixo
            do ecrã: em três dias, seis pessoas tocaram em "Criar o meu jogo"
            e nenhuma passou daqui. O resto tem valores habituais (futsal,
            22:30, 3€) e muda-se depois dentro da app. */}
        {step===1&&<>
          <label htmlFor="nome-jogo" style={{display:"block",color:"white",fontWeight:800,fontSize:22,lineHeight:1.25,marginBottom:14}}>Como se chama o teu jogo?</label>
          <input id="nome-jogo" className="text-input" autoFocus value={groupName} onChange={e=>{if(!escreveuNome.current&&e.target.value){escreveuNome.current=true;marcarPasso("escreveu_nome");}setGroupName(e.target.value);}} onKeyDown={e=>{if(e.key==="Enter")continuarPasso1();}} placeholder="Ex: Futebolada de quarta" enterKeyHint="next" style={{marginBottom:12}}/>
          <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:20}}>
            {["Futebolada de quarta","Futsal dos amigos","Jogo de sexta"].map(ex=>(
              <button key={ex} type="button" onClick={()=>{if(!escreveuNome.current){escreveuNome.current=true;marcarPasso("escreveu_nome");}setGroupName(ex);}} style={{padding:"8px 12px",borderRadius:20,border:"1px solid #2e3324",background:"#141414",color:"#a3a897",fontSize:13,cursor:"pointer"}}>{ex}</button>
            ))}
          </div>
          <button className="btn-big" style={greenBtn} onClick={continuarPasso1}>Continuar →</button>
          <p style={{color:"#98a290",fontSize:12.5,lineHeight:1.5,marginTop:14,textAlign:"center"}}>O dia, a hora, o local e o preço acertas depois, dentro da app.</p>
        </>}
        {step===2&&<>
          <p style={{color:"#aab3a3",fontSize:12,marginBottom:20}}>Os teus dados como administrador</p>
          <label style={fieldLabel}>O TEU NOME *</label>
          {/* O utilizador é sugerido a partir do nome enquanto a pessoa não
              lhe mexer: metade de quem chegava aqui desistia neste campo. */}
          <input className="text-input" value={adminName} onChange={e=>{const v=e.target.value; if(adminUsername===normalizeUsername(adminName)) setAdminUsername(normalizeUsername(v)); setAdminName(v);}} placeholder="Ex: João Silva" style={{marginBottom:14}}/>
          <label style={fieldLabel}>UTILIZADOR *</label>
          <input className="text-input" value={adminUsername} onChange={e=>setAdminUsername(normalizeUsername(e.target.value))} placeholder="Ex: joaosilva" autoCapitalize="none" style={{marginBottom:4}}/>
          <p style={{color:"#98a290",fontSize:12,margin:"0 0 14px"}}>É com este nome que entras na app.</p>
          <label style={fieldLabel}>PASSWORD *</label>
          <input className="text-input" type="password" value={adminPassword} onChange={e=>setAdminPassword(e.target.value)} placeholder="••••••" style={{marginBottom:14}}/>
          {/* Telemóvel e email são opcionais: ficam fechados para o ecrã
              mostrar só o que é preciso. */}
          {!maisOpcoes?(
            <button type="button" onClick={()=>setMaisOpcoes(true)} style={{background:"none",border:"none",color:"#a3a897",fontSize:13,padding:"2px 0 16px",cursor:"pointer",textDecoration:"underline"}}>+ Telemóvel e email (opcional)</button>
          ):<>
            <label style={fieldLabel}>TELEMÓVEL (opcional)</label>
            <input className="text-input" type="tel" value={adminPhone} onChange={e=>setAdminPhone(e.target.value)} placeholder="9XX XXX XXX" style={{marginBottom:14}}/>
            <label style={fieldLabel}>EMAIL (opcional)</label>
            <input className="text-input" type="email" value={adminEmail} onChange={e=>setAdminEmail(e.target.value)} placeholder="o.teu@email.pt" autoCapitalize="none" autoCorrect="off" style={{marginBottom:6}}/>
            <p style={{color:"#98a290",fontSize:11,marginBottom:14,lineHeight:1.4}}>Só para te podermos ajudar se perderes o acesso. Não enviamos publicidade.</p>
          </>}
          <p style={{color:"#98a290",fontSize:10.5,lineHeight:1.5,marginBottom:14}}>🔒 Os teus dados só são visíveis dentro do teu grupo e servem apenas para organizar os jogos.</p>
          <button className="btn-big" style={greenBtn} onClick={handleCreate} disabled={loading}>{loading?"A criar o teu jogo...":"🚀 Criar o meu jogo"}</button>
        </>}
      </div>
    </div>
  );
}

// ── PEDIDO PENDENTE VIEW ──────────────────────────────────────────────────────
function PedidoPendenteView({groupName=null, status="pending", onTryAnother, onLogout}) {
  const isRejected = status==="rejected";
  return (
    <div style={{background:"#0a0b08",minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:"24px",textAlign:"center"}}>
      <div style={{fontSize:64,marginBottom:20}}>{isRejected?"🚫":"⏳"}</div>
      <div style={{color:"white",fontSize:22,fontWeight:800,marginBottom:10}}>{isRejected?"Pedido não aceite":"Pedido enviado"}</div>
      <div style={{color:"#aab3a3",fontSize:14,lineHeight:1.7,maxWidth:300,marginBottom:32}}>
        {isRejected
          ? <>O teu pedido para entrar {groupName?<>em <strong style={{color:"#d4af37"}}>{groupName}</strong></>:"no grupo"} não foi aceite pelo admin.</>
          : <>Estás à espera que o admin {groupName?<>de <strong style={{color:"#d4af37"}}>{groupName}</strong></>:""} aprove a tua entrada. Assim que for aceite, avisamos-te.</>}
      </div>
      {!isRejected&&<>
        <div style={{color:"#c9cdbd",fontSize:13,lineHeight:1.6,maxWidth:300,margin:"-14px 0 18px"}}>Para ser mais rápido, avisa o admin no vosso grupo de WhatsApp.</div>
        <button onClick={()=>window.location.reload()} style={{width:"100%",maxWidth:300,padding:"14px",background:"#d4af37",border:"none",borderRadius:12,color:"#0a0b08",fontWeight:800,fontSize:14,cursor:"pointer",marginBottom:10}}>
          Já fui aceite? Ver agora
        </button>
      </>}
      <button onClick={onTryAnother} style={{width:"100%",maxWidth:300,padding:"14px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontWeight:700,fontSize:14,cursor:"pointer",marginBottom:10}}>
        Tentar outro código
      </button>
      <button onClick={onLogout} style={{width:"100%",maxWidth:300,padding:"14px",background:"transparent",border:"none",color:"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer"}}>
        Sair
      </button>
    </div>
  );
}

// ── ENTRAR VAGA ABERTA (sem conta, sem login) ────────────────────────────────
function EntrarVagaView({code, setView}) {
  const [phase, setPhase]       = useState("loading"); // loading | error | form | submitting | success
  const [info, setInfo]         = useState(null);
  const [errorMsg, setErrorMsg] = useState("");
  const [resultStatus, setResultStatus] = useState(null);
  const [name, setName]         = useState("");
  const [phone, setPhone]       = useState("");
  const [position, setPosition] = useState("");

  useEffect(()=>{
    (async()=>{
      if(!code){ setErrorMsg("Link inválido."); setPhase("error"); return; }
      const result = await callOpenJoin({action:"peek", code});
      if(result?.error){ setErrorMsg(result.error); setPhase("error"); return; }
      setInfo(result);
      setPosition(sportConfig(result.sport_type).positions[0]);
      setPhase("form");
    })();
  },[code]);

  const handleJoin = async() => {
    if(!name.trim()){ return; }
    setPhase("submitting");
    const result = await callOpenJoin({action:"join", code, name:name.trim(), phone:phone.trim()||null, position});
    if(result?.error){ setErrorMsg(result.error); setPhase("error"); return; }
    setResultStatus(result.status);
    setPhase("success");
  };

  const shell = (children) => (
    <div style={{background:"#0a0b08",minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:"24px",textAlign:"center"}}>
      {children}
    </div>
  );

  if(phase==="loading") return shell(<div style={{color:"#aab3a3",fontSize:14}}>A verificar o link...</div>);

  if(phase==="error") return shell(<>
    <div style={{fontSize:56,marginBottom:16}}>😕</div>
    <div style={{color:"white",fontSize:18,fontWeight:800,marginBottom:8}}>Não foi possível continuar</div>
    <div style={{color:"#aab3a3",fontSize:13,lineHeight:1.6,maxWidth:300,marginBottom:24}}>{errorMsg}</div>
    <button onClick={()=>setView("landing")} style={{padding:"12px 24px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontWeight:700,fontSize:13,cursor:"pointer"}}>Ir para a Hoje Há Jogo</button>
  </>);

  if(phase==="success") return shell(<>
    <div style={{fontSize:64,marginBottom:16}}>{resultStatus==="in"?"✅":"⏳"}</div>
    <div style={{color:"white",fontSize:20,fontWeight:800,marginBottom:8}}>{resultStatus==="in"?"Estás dentro!":"Ficaste na lista de espera"}</div>
    <div style={{color:"#aab3a3",fontSize:14,lineHeight:1.7,maxWidth:300,marginBottom:8}}>
      {resultStatus==="in"
        ? <>Aparece em <strong style={{color:"#d4af37"}}>{info.location}</strong> no dia marcado. Boa sorte!</>
        : <>O jogo já está cheio, mas ficaste em lista de espera — se alguém desistir, entras automaticamente.</>}
    </div>
    <div style={{color:"#98a290",fontSize:12,marginBottom:28}}>{new Date(info.date).toLocaleDateString("pt-PT",{weekday:"long",day:"numeric",month:"long"})} às {info.time}</div>
    <a href="https://hojehajogo.pt" style={{padding:"12px 24px",background:"linear-gradient(180deg,#2fd66b,#1ea851)",borderRadius:12,color:"#04240f",fontWeight:800,fontSize:13,textDecoration:"none"}}>Conhecer a Hoje Há Jogo →</a>
  </>);

  // phase === "form"
  const cfg = sportConfig(info.sport_type);
  return shell(<div style={{width:"100%",maxWidth:340}}>
    <div style={{fontSize:11,fontWeight:700,color:"#98a290",letterSpacing:2,marginBottom:6}}>VAGA ABERTA</div>
    <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:"#d4af37",letterSpacing:1,marginBottom:16}}>{info.group_name}</div>
    <div style={{background:"#141414",border:"1px solid #262626",borderRadius:14,padding:"16px",marginBottom:20,textAlign:"left"}}>
      <div style={{fontSize:13,color:"white",fontWeight:700,marginBottom:4}}>📅 {new Date(info.date).toLocaleDateString("pt-PT",{weekday:"long",day:"numeric",month:"long"})} às {info.time}</div>
      {info.location&&<div style={{fontSize:12,color:"#aab3a3",marginBottom:4}}>📍 {info.location}</div>}
      <div style={{fontSize:12,color:"#aab3a3",marginBottom:4}}>💰 {info.cost_per_player}€ por jogador</div>
      <div style={{fontSize:12,color:info.spots_left>0?"#4ade80":"#f87171",fontWeight:700}}>{info.spots_left>0?`${info.spots_left} vagas livres`:"Sem vagas — entras em lista de espera"}</div>
    </div>
    <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.3}}>O TEU NOME *</label>
    <input className="text-input" value={name} onChange={e=>setName(e.target.value)} placeholder="Ex: João Silva" style={{marginBottom:14}}/>
    <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.3}}>TELEMÓVEL (opcional)</label>
    <input className="text-input" type="tel" value={phone} onChange={e=>setPhone(e.target.value)} placeholder="9XX XXX XXX" style={{marginBottom:14}}/>
    <label style={{color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.3}}>POSIÇÃO</label>
    <div style={{display:"flex",gap:8,marginBottom:20,flexWrap:"wrap"}}>
      {cfg.positions.map(pos=>(
        <button key={pos} type="button" onClick={()=>setPosition(pos)} style={{flex:"1 1 auto",minWidth:100,padding:"8px",borderRadius:10,border:`2px solid ${position===pos?"#1ea851":"#262626"}`,background:position===pos?"rgba(30,168,81,0.15)":"#141414",color:position===pos?"#4ade80":"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer"}}>{pos}</button>
      ))}
    </div>
    <button onClick={handleJoin} disabled={!name.trim()} style={{width:"100%",padding:"16px",background:name.trim()?"linear-gradient(180deg,#2fd66b,#1ea851)":"#262626",border:"none",borderRadius:12,color:name.trim()?"#04240f":"#98a290",fontWeight:800,fontSize:15,cursor:name.trim()?"pointer":"default"}}>
      {phase==="submitting"?"A entrar...":"⚽ Quero jogar"}
    </button>
    <p style={{color:"#98a290",fontSize:10.5,lineHeight:1.5,marginTop:14}}>Não precisas de criar conta. Só te vêem quem vai jogar contigo, nunca dados privados do grupo.</p>
  </div>);
}

// ── ENTRAR CONVITE VIEW ───────────────────────────────────────────────────────
function EntrarConviteView({setView, showToast, currentUser=null, onGrupoAdicionado=null, onBack=null}) {
  const [code, setCode]         = useState(()=>{
    const c=localStorage.getItem("hhb_url_code");
    if(c){ localStorage.removeItem("hhb_url_code"); return c; }
    return "";
  });
  const [group, setGroup]       = useState(null);
  const [step, setStep]         = useState(1); // 1=código, 2=escolha, 3=login, 4=registo
  const [name, setName]         = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [phone, setPhone]       = useState("");
  const [email, setEmail]       = useState("");
  const [loading, setLoading]   = useState(false);
  const codigoJaMarcado = useRef(false);

  const checkCode = async() => {
    if(!code.trim()){showToast("Insere o código de convite","err");return;}
    setLoading(true);
    const result=await callVerifyInvite(code.trim());
    setLoading(false);
    if(result?.error){marcarPasso("codigo_recusado");showToast(result.error,"err");return;}
    // Uma vez por sessão. O código que vem no link é verificado sozinho à
    // chegada, e se a pessoa carregar também no botão o mesmo passo era
    // contado duas vezes — o que fazia a mesma visita parecer duas.
    if(!codigoJaMarcado.current){codigoJaMarcado.current=true;marcarPasso("codigo_aceite");}
    setGroup(result.group); setStep(2);
  };

  // Auto-verificar se código veio do URL (QR Code)
  useEffect(()=>{
    if(code&&code.length>=6) checkCode();
  },[]);

  const handleLogin = async() => {
    if(!username.trim()||!password.trim()){showToast("Preenche os campos","err");return;}
    setLoading(true);
    const u=normalizeUsername(username);
    // Usar Edge Function para verificar password (suporta hashed)
    // Primeiro tenta no grupo
    let result=await callLogin(u, password, group.id);
    // Se o utilizador não existe NESTE grupo, tenta sem group_id (conta criada
    // via "Criar conta"). Só nesse caso — repetir com a password errada gastava
    // duas das cinco tentativas permitidas por cada tentativa real.
    if(result?.error==="Utilizador não encontrado"){
      result=await callLogin(u, password, null);
    }
    const p=result?.player||null;
    if(!p){showToast("Utilizador ou password incorretos","err");setLoading(false);return;}
    await establishSession(result.session);
    // Já é membro ativo deste grupo? Só nesse caso entra logo — caso contrário
    // fica em espera pela aprovação do admin (novo pedido, ou já pendente).
    const{data:existing}=await supabase.from("player_groups").select("membership_status").eq("player_id",p.id).eq("group_id",group.id).maybeSingle();
    if(existing?.membership_status==="active"){
      if(!p.group_id) await supabase.from("players").update({group_id:group.id}).eq("id",p.id);
      // Entrar por convite com conta já feita também é chegar ao fim do funil.
      // Sem esta marca, quem seguia por aqui desaparecia da medição logo a
      // seguir ao código aceite e ficava indistinguível de quem desiste.
      marcarPasso("entrou_no_grupo");
      localStorage.setItem("hhb_session",JSON.stringify({playerId:p.id,groupId:group.id}));
      window.location.reload();
      return;
    }
    // Quem tem o convite entra logo (06/12): o convite já é a autorização.
    const{data:estado,error:errEntrar}=await supabase.rpc("entrar_no_grupo",{p_code:group.invite_code||code});
    if(errEntrar){ showToast(errEntrar.message||"Não foi possível entrar no grupo","err"); setLoading(false); return; }
    linkOneSignal(p.id);
    marcarPasso("entrou_no_grupo");
    localStorage.setItem("hhb_session",JSON.stringify(estado==="active"?{playerId:p.id,groupId:group.id}:{playerId:p.id}));
    window.location.reload();
  };

  const handleRegister = async() => {
    if(!name.trim()||!password.trim()){showToast("Escreve o teu nome e uma password","err");return;}
    setLoading(true);
    const color=AVATAR_COLORS[Math.floor(Math.random()*AVATAR_COLORS.length)];
    // Cria a conta sem grupo — só fica associada ao grupo quando o admin
    // aprovar o pedido (ver player_groups.membership_status abaixo).
    // O utilizador sai do nome; se já existir, usa-se a sugestão do servidor.
    let user=normalizeUsername(name);
    let regResult=await callRegister({name:name.trim(),username:user,password,phone:null,email:null,avatar_color:color,group_id:null});
    if(regResult?.error&&regResult.suggestion){ user=regResult.suggestion; regResult=await callRegister({name:name.trim(),username:user,password,phone:null,email:null,avatar_color:color,group_id:null}); }
    if(regResult?.error){showToast(regResult.error,"err");setLoading(false);return;}
    const inserted=regResult.player;
    marcarPasso("conta_criada");
    await establishSession(regResult.session);
    const{data:estado,error:errEntrar}=await supabase.rpc("entrar_no_grupo",{p_code:group.invite_code||code});
    if(errEntrar){ showToast(errEntrar.message||"Conta criada, mas não foi possível entrar no grupo","err"); setLoading(false); return; }
    linkOneSignal(inserted.id);
    marcarPasso("entrou_no_grupo");
    showToast(estado==="active"?`Bem-vindo! O teu utilizador é ${user} 🎉`:`Conta criada (utilizador: ${user}). Pedido enviado ao admin.`);
    localStorage.setItem("hhb_session",JSON.stringify(estado==="active"?{playerId:inserted.id,groupId:group.id}:{playerId:inserted.id}));
    await new Promise(r=>setTimeout(r,1800));
    window.location.reload();
  };

  const fieldLabel={color:"#aab3a3",fontSize:11,fontWeight:700,display:"block",marginBottom:6,letterSpacing:0.3};
  const greenBtn={background:"linear-gradient(180deg,#2fd66b,#1ea851)",color:"#04240f",border:"none"};
  return (
    <div style={{background:"#0a0b08",minHeight:"100vh"}}>
      <div style={{background:"#141414",padding:"16px 20px",borderBottom:"1px solid #262626",display:"flex",alignItems:"center",gap:10}}>
        <button onClick={()=>step===1?(onBack?onBack():setView("landing")):setStep(step===4||step===3?2:1)} style={{background:"transparent",border:"none",color:"white",cursor:"pointer",padding:4}}><Icon name="left" size={18}/></button>
        <span style={{color:"white",fontWeight:700,fontSize:16}}>Entrar com convite</span>
      </div>
      <div style={{padding:"24px 20px",maxWidth:440,margin:"0 auto"}}>

        {/* PASSO 1 — código */}
        {step===1&&<>
          <p style={{color:"#aab3a3",fontSize:13,marginBottom:24}}>Insere o código que recebeste do organizador</p>
          <label style={fieldLabel}>CÓDIGO DE CONVITE</label>
          <input className="text-input" value={code} onChange={e=>{
            const clean=e.target.value.toUpperCase().replace(/[^A-Z0-9]/g,"").slice(0,7);
            setCode(clean.length>3?clean.slice(0,3)+"-"+clean.slice(3):clean);
          }} placeholder="Ex: HHJ-X7K9" autoCapitalize="characters" style={{marginBottom:24,fontFamily:"'Bebas Neue',cursive",fontSize:20,letterSpacing:3,textAlign:"center"}}/>
          <button className="btn-big" style={greenBtn} onClick={checkCode} disabled={loading}>{loading?"A verificar...":"Verificar código →"}</button>
          {/* Quem chega aqui com sessão iniciada e sem grupo nenhum pode não ter
              código nenhum para pôr — pode ser quem quer montar o seu próprio
              grupo. Sem esta saída, o ecrã era um beco: um campo que a pessoa
              não tem como preencher e mais nada. */}
          <div style={{marginTop:28,paddingTop:22,borderTop:"1px solid #262626",textAlign:"center"}}>
            <p style={{color:"#aab3a3",fontSize:13,marginBottom:12}}>{currentUser?"Não tens código? És tu que vais organizar?":"Não tens código? Pede ao organizador o link do grupo — ou vê primeiro como funciona."}</p>
            {!currentUser&&<button onClick={()=>setView("demo")} style={{width:"100%",padding:"15px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontWeight:700,fontSize:14,cursor:"pointer",marginBottom:8}}>
              👀 Ver um grupo a funcionar
            </button>}
            <button onClick={()=>setView("criar-grupo")} style={{width:"100%",padding:"15px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontWeight:700,fontSize:14,cursor:"pointer"}}>
              ⚽ Criar o meu grupo
            </button>
          </div>
        </>}

        {/* PASSO 2 — escolha (ou adicionar grupo se já autenticado) */}
        {step===2&&group&&<>
          <div style={{background:"rgba(212,175,55,0.1)",border:"1px solid #d4af37",borderRadius:12,padding:"14px",marginBottom:28,textAlign:"center"}}>
            <div style={{color:"#d4af37",fontSize:12,marginBottom:4}}>GRUPO ENCONTRADO</div>
            <div style={{color:"white",fontSize:18,fontWeight:700}}>{group.name}</div>
            {group.location&&<div style={{color:"#aab3a3",fontSize:12,marginTop:4}}>📍 {group.location}</div>}
          </div>
          {currentUser ? (
            /* Já autenticado — só adicionar grupo */
            <button onClick={async()=>{
              setLoading(true);
              const{data:existing}=await supabase.from("player_groups").select("membership_status").eq("player_id",currentUser.id).eq("group_id",group.id).maybeSingle();
              if(existing?.membership_status==="active"){
                if(!currentUser.group_id||currentUser.group_id!==group.id) await supabase.from("players").update({group_id:group.id}).eq("id",currentUser.id);
                linkOneSignal(currentUser.id, group.id);
                showToast(`${group.name} adicionado! 🎉`);
                await new Promise(r=>setTimeout(r,500));
                setLoading(false);
                if(onGrupoAdicionado) onGrupoAdicionado();
                else setView("landing");
                return;
              }
              const{data:estado,error}=await supabase.rpc("entrar_no_grupo",{p_code:group.invite_code||code});
              if(error){ showToast(error.message||"Não foi possível entrar no grupo","err"); setLoading(false); return; }
              linkOneSignal(currentUser.id, group.id);
              marcarPasso("entrou_no_grupo");
              showToast(estado==="active"?`Entraste em ${group.name}! 🎉`:"Pedido enviado! O admin vai aceitar em breve.");
              await new Promise(r=>setTimeout(r,600));
              setLoading(false);
              if(onGrupoAdicionado) onGrupoAdicionado();
              else setView("landing");
            }} style={{width:"100%",...greenBtn,borderRadius:12,padding:"16px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:10,fontSize:15,fontWeight:800}} disabled={loading}>
              {loading?"A processar...":"✅ Adicionar aos meus grupos"}
            </button>
          ) : (
            /* Não autenticado — login ou criar conta */
            <div style={{display:"flex",flexDirection:"column",gap:10}}>
              <button onClick={()=>setStep(3)} style={{width:"100%",...greenBtn,borderRadius:12,padding:"16px",cursor:"pointer",display:"flex",alignItems:"center",gap:14,textAlign:"left"}}>
                <div style={{width:40,height:40,background:"rgba(4,36,15,0.2)",borderRadius:10,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                  <Icon name="shield" size={20}/>
                </div>
                <div>
                  <div style={{fontSize:14,fontWeight:700}}>Já tenho conta</div>
                  <div style={{color:"rgba(4,36,15,0.7)",fontSize:12}}>Entrar com utilizador e password</div>
                </div>
              </button>
              <button onClick={()=>setStep(4)} style={{width:"100%",background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"16px",cursor:"pointer",display:"flex",alignItems:"center",gap:14,textAlign:"left"}}>
                <div style={{width:40,height:40,background:"rgba(212,175,55,0.1)",borderRadius:10,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
                  <Icon name="plus" size={20}/>
                </div>
                <div>
                  <div style={{color:"white",fontSize:14,fontWeight:700}}>Criar conta</div>
                  <div style={{color:"#98a290",fontSize:12}}>Primeira vez neste grupo</div>
                </div>
              </button>
            </div>
          )}
        </>}

        {/* PASSO 3 — login */}
        {step===3&&group&&<>
          <p style={{color:"#aab3a3",fontSize:13,marginBottom:20}}>Entra com a tua conta do grupo <strong style={{color:"#d4af37"}}>{group.name}</strong></p>
          <label style={fieldLabel}>USERNAME</label>
          <input className="text-input" value={username} onChange={e=>setUsername(e.target.value)} placeholder="O teu username..." autoCapitalize="none" style={{marginBottom:14}}/>
          <label style={fieldLabel}>PASSWORD</label>
          <input className="text-input" type="password" value={password} onChange={e=>setPassword(e.target.value)} placeholder="••••••" onKeyDown={e=>e.key==="Enter"&&handleLogin()} style={{marginBottom:24}}/>
          <button className="btn-big" style={greenBtn} onClick={handleLogin} disabled={loading}>{loading?"A entrar...":"Entrar →"}</button>
        </>}

        {/* PASSO 4 — registo */}
        {step===4&&group&&<>
          <p style={{color:"#aab3a3",fontSize:13,marginBottom:20}}>Criar conta no grupo <strong style={{color:"#d4af37"}}>{group.name}</strong></p>
          <label style={fieldLabel}>O TEU NOME *</label>
          <input className="text-input" value={name} onChange={e=>setName(e.target.value)} placeholder="Ex: Pedro Santos" style={{marginBottom:14}}/>
          <label style={fieldLabel}>PASSWORD *</label>
          <input className="text-input" type="password" value={password} onChange={e=>setPassword(e.target.value)} placeholder="••••••" style={{marginBottom:6}}/>
          {name.trim()&&<p style={{color:"#98a290",fontSize:12,margin:"0 0 14px"}}>Para entrares noutro telemóvel usas o utilizador <b style={{color:"#e9eadf"}}>{normalizeUsername(name)}</b> e esta password.</p>}
          <p style={{color:"#98a290",fontSize:10.5,lineHeight:1.5,marginBottom:14}}>🔒 Os teus dados só são visíveis dentro do teu grupo e servem apenas para organizar os jogos.</p>
          <button className="btn-big" style={greenBtn} onClick={handleRegister} disabled={loading}>{loading?"A criar conta...":"✅ Criar conta e entrar"}</button>
        </>}

      </div>
    </div>
  );
}

// ── BOTTOM NAV ───────────────────────────────────────────────────────────────
function BottomNav({view, setView, isAdmin, hasDebts, unreadChat, adminAlert=false, showToast}) {
  const items = isAdmin
    ? [{key:"admin",icon:"⚽",label:"Jogo"},{key:"financas",icon:"💸",label:"Finanças"},{key:"stats",icon:"📊",label:"Stats"},{key:"profile",icon:"👤",label:"Perfil"}]
    : [{key:"player",icon:"⚽",label:"Jogo"},{key:"financas",icon:"💸",label:"Finanças"},{key:"stats",icon:"📊",label:"Stats"},{key:"profile",icon:"👤",label:"Perfil"}];
  return (
    <div style={{position:"fixed",bottom:0,left:"50%",transform:"translateX(-50%)",width:"100%",maxWidth:480,background:"#0a0b08",borderTop:"1px solid #262626",display:"flex",zIndex:100,paddingBottom:"env(safe-area-inset-bottom)",boxShadow:"0 -8px 24px rgba(0,0,0,0.6)"}}>
      {items.map(item=>{
        const isActive=view===item.key;
        return (
          <button key={item.key} onClick={()=>{
            setView(item.key);
          }} style={{flex:1,padding:"8px 4px 10px",background:"transparent",border:"none",cursor:"pointer",display:"flex",flexDirection:"column",alignItems:"center",gap:2,position:"relative"}}>
            <span style={{fontSize:20}}>{item.icon}</span>
            <span style={{fontSize:11,fontWeight:700,color:isActive?"#d4af37":"#aab3a3",letterSpacing:0.3}}>{item.label}</span>
            {isActive&&<div style={{position:"absolute",bottom:0,left:"25%",right:"25%",height:2,background:"#d4af37",borderRadius:99}}/>}
            {item.key==="financas"&&hasDebts&&<div style={{position:"absolute",top:6,right:"25%",width:7,height:7,background:"#dc2626",borderRadius:"50%"}}/>}
            {item.key==="chat"&&unreadChat&&<div style={{position:"absolute",top:6,right:"25%",width:7,height:7,background:"#dc2626",borderRadius:"50%"}}/>}
            {item.key==="admin"&&adminAlert&&<div style={{position:"absolute",top:6,right:"25%",width:7,height:7,background:"#2563eb",borderRadius:"50%"}}/>}
          </button>
        );
      })}
    </div>
  );
}

// ── EXPANDABLE CARD ──────────────────────────────────────────────────────────
function ExpandableCard({title, children, defaultOpen=false}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div style={{background:"#141414",border:"1px solid #262626",borderRadius:14,marginBottom:10,overflow:"hidden",boxShadow:"0 2px 8px rgba(0,0,0,0.45)"}}>
      <button onClick={()=>setOpen(v=>!v)} style={{width:"100%",display:"flex",justifyContent:"space-between",alignItems:"center",padding:"12px 14px",background:"transparent",border:"none",cursor:"pointer",color:"white",fontFamily:"'DM Sans',sans-serif"}}>
        <span style={{fontSize:12,fontWeight:800,letterSpacing:1,color:"#8ba593"}}>{title}</span>
        <span style={{fontSize:14,color:"#4ade80",transition:"transform 0.2s",transform:open?"rotate(180deg)":"rotate(0deg)"}}>▼</span>
      </button>
      {open&&<div style={{padding:"0 14px 14px"}}>{children}</div>}
    </div>
  );
}

// ── TEAMS REVEAL ─────────────────────────────────────────────────────────────
function TeamsReveal({confirmed, players=[], onReassign, sportType="futsal", isAdmin=false, onMovePlayer, teamConfig={}}) {
  // As equipas já sorteadas estão guardadas na base de dados. Antes isto não
  // olhava para elas: o estado começava sempre em "idle", por isso bastava
  // recarregar a app (ou o ecrã voltar a montar) para reaparecer o botão
  // "REVELAR EQUIPAS" como se nada tivesse sido sorteado.
  const jaHaEquipas = confirmed.some(p=>{
    const pl=players.find(x=>x.id===p.id)||p;
    return !!pl.team;
  });
  // Só guardamos o que o utilizador forçou nesta sessão; o resto vem dos dados.
  const [forcado, setForcado] = useState(null);
  const phase = forcado ?? (jaHaEquipas?"revealed":"idle");
  const setPhase = setForcado;
  const [displayNames, setDisplayNames] = useState([]);
  const intervalRef = useRef(null);
  const startReveal = () => {
    setPhase("animating"); let ticks=0;
    intervalRef.current=setInterval(()=>{
      setDisplayNames([...confirmed].sort(()=>Math.random()-0.5).slice(0,4).map(p=>p.name));
      ticks++;
      if(ticks>=20){
        clearInterval(intervalRef.current);
        // Passar a lista TODA e não só os confirmados: quem recebe isto
        // substitui a lista de jogadores pelo que lhe der, e com só os
        // confirmados os restantes desapareciam do ecrã até ao recarregamento
        // seguinte.
        //
        // forcado: foi o admin a pedir o sorteio, por isso baralha mesmo tudo
        // — incluindo as equipas que ele tivesse arrumado à mão.
        if(onReassign) onReassign(players.length?players:confirmed,{forcado:true});
        setPhase("revealed");
      }
    },100);
  };
  useEffect(()=>()=>clearInterval(intervalRef.current),[]);

  // Quem confirma presença já não mexe nas equipas (só o admin pode), por isso
  // quem chega depois do sorteio fica sem equipa nenhuma e desaparecia do
  // quadro. Quando o admin abre este ecrã, encaixam-se os que faltam na equipa
  // com menos gente — sem baralhar quem já lá estava.
  const semEquipa = confirmed.filter(p=>{
    const pl=players.find(x=>x.id===p.id)||p;
    return !pl.team;
  }).map(p=>p.id);
  const assinatura = semEquipa.join(",");
  const encaixadosRef = useRef("");
  useEffect(()=>{
    if(phase!=="revealed"||!isAdmin||!onReassign) return;
    if(!assinatura||encaixadosRef.current===assinatura) return;
    encaixadosRef.current=assinatura;
    onReassign(players.length?players:confirmed,{forcado:false});
  },[phase,isAdmin,assinatura]);

  if(phase==="idle") return <button onClick={startReveal} style={{width:"100%",padding:"14px",borderRadius:12,border:"1px solid #ffffff",background:"#262626",color:"#ffffff",fontFamily:"'Bebas Neue',cursive",fontSize:16,letterSpacing:2,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:8}}>🎲 REVELAR EQUIPAS</button>;
  if(phase==="animating") return <div style={{background:"#0a1a0a",borderRadius:12,padding:"20px",textAlign:"center",border:"1px solid #1ea851"}}><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#4ade80",marginBottom:12,letterSpacing:3}}>🎲 A SORTEAR...</div><div style={{display:"flex",flexWrap:"wrap",gap:8,justifyContent:"center"}}>{displayNames.map((name,i)=><span key={i} style={{background:"rgba(30,168,81,0.2)",borderRadius:20,padding:"4px 14px",fontSize:13,fontWeight:700,color:"#4ade80",border:"1px solid #1ea851"}}>{name}</span>)}</div></div>;
  return <div><AutoTeamsDisplay confirmed={confirmed} players={players} sportType={sportType} isAdmin={isAdmin} onMovePlayer={onMovePlayer} teamConfig={teamConfig}/><button onClick={()=>setPhase("idle")} style={{width:"100%",marginTop:8,padding:"8px",borderRadius:10,border:"1px solid #262626",background:"transparent",color:"#aab3a3",fontSize:11,cursor:"pointer"}}>🔄 Sortear novamente</button></div>;
}

// ── AUTO TEAMS DISPLAY ───────────────────────────────────────────────────────
function AutoTeamsDisplay({confirmed, players=[], sportType="futsal", isAdmin=false, onMovePlayer, teamConfig={}}) {
  const [movingId, setMovingId] = useState(null);
  if(!confirmed.length) return null;
  const groups={};
  confirmed.forEach(p=>{const pl=(players||[]).find(pl=>pl.id===p.id)||p;const team=pl.team||"SUB";if(!groups[team])groups[team]=[];groups[team].push({...p,position:pl.position});});
  const activeTeams=["A","B","C"].filter(t=>groups[t]?.length>0);
  const subs=groups["SUB"]||[];
  const teamOptions=["A","B","C"].slice(0,numTeamsFor(confirmed.length,sportType));
  if(activeTeams.length===0) return <div style={{background:"#141414",borderRadius:12,padding:"12px",textAlign:"center",fontSize:13,color:"#aab3a3"}}>As equipas formam-se automaticamente quando os jogadores confirmam presença.</div>;
  const movePicker=(p,currentTeam)=>isAdmin&&movingId===p.id&&(
    <div style={{display:"flex",gap:4,flexWrap:"wrap",marginTop:3}}>
      {[...teamOptions,"SUB"].filter(t=>t!==currentTeam).map(t=>(
        <button key={t} onClick={()=>{onMovePlayer(p.id,t);setMovingId(null);}} style={{fontSize:12,padding:"8px 12px",borderRadius:8,border:"1px solid #262626",background:"#0a1a0a",color:"#aab3a3",fontWeight:700,cursor:"pointer"}}>
          → {t==="SUB"?"Suplente":teamLabel(teamConfig,t)}
        </button>
      ))}
    </div>
  );
  return (
    <div style={{display:"flex",flexDirection:"column",gap:10}}>
      {activeTeams.map((teamName,ti)=>{
        const color=teamStyle(teamConfig,teamName,ti),team=groups[teamName]||[];
        return <div key={teamName} style={{background:color.bg,border:`1px solid ${color.border}`,borderRadius:12,padding:"10px 12px"}}><div style={{fontSize:11,fontWeight:800,color:color.text,letterSpacing:1,marginBottom:8}}>{color.label.toUpperCase()}</div><div style={{display:"flex",flexWrap:"wrap",gap:5}}>{team.map(p=>{const isGk=["GR","Guarda-Redes"].includes(p.position);return <div key={p.id} style={{display:"flex",flexDirection:"column"}}><div onClick={isAdmin?()=>setMovingId(movingId===p.id?null:p.id):undefined} style={{display:"flex",alignItems:"center",gap:5,background:isGk?"rgba(37,99,235,0.2)":"rgba(0,0,0,0.2)",borderRadius:20,padding:"4px 10px",fontSize:12,fontWeight:700,color:color.text,border:`1px solid ${isGk?"#60a5fa":color.border}`,cursor:isAdmin?"pointer":"default"}}><Avatar player={(players||[]).find(pl=>pl.id===p.id)||p} size={18}/>{p.name}{isGk&&<span style={{fontSize:11}}>🧤</span>}</div>{movePicker(p,teamName)}</div>;})}</div></div>;
      })}
      {subs.length>0&&<div style={{background:"rgba(255,255,255,0.05)",border:"1px dashed #98a290",borderRadius:12,padding:"10px 12px"}}><div style={{fontSize:11,fontWeight:800,color:"#aab3a3",letterSpacing:1,marginBottom:6}}>SUPLENTES</div><div style={{display:"flex",flexWrap:"wrap",gap:5}}>{subs.map(p=><div key={p.id} style={{display:"flex",flexDirection:"column"}}><div onClick={isAdmin?()=>setMovingId(movingId===p.id?null:p.id):undefined} style={{display:"flex",alignItems:"center",gap:5,background:"#1a1f1a",borderRadius:20,padding:"4px 10px",fontSize:12,fontWeight:700,color:"#aab3a3",border:"1px solid #2a332a",cursor:isAdmin?"pointer":"default"}}><Avatar player={(players||[]).find(pl=>pl.id===p.id)||p} size={18}/>{p.name}</div>{movePicker(p,"SUB")}</div>)}</div></div>}
      {isAdmin&&<p style={{fontSize:10,color:"#98a290",marginTop:2}}>Toca num jogador para o mover de equipa.</p>}
    </div>
  );
}

// ── MVP VOTE ─────────────────────────────────────────────────────────────────
// Conta o tempo que falta até um instante. Atualiza-se sozinho a cada 30s —
// não precisa de mais que isto para uma janela de 12h.
function useCountdownTo(deadline) {
  const [now,setNow]=useState(Date.now());
  useEffect(()=>{
    if(!deadline) return;
    const id=setInterval(()=>setNow(Date.now()),30000);
    return ()=>clearInterval(id);
  },[deadline]);
  if(!deadline) return 0;
  return Math.max(0,new Date(deadline).getTime()-now);
}
// Selo que mostra quanto falta para a votação do MVP fechar de vez — fica
// vermelho a piscar na última hora, para não passar despercebido.
function MvpCountdownBadge({deadline}) {
  const ms=useCountdownTo(deadline);
  if(ms<=0) return null;
  const totalMin=Math.floor(ms/60000);
  const h=Math.floor(totalMin/60),m=totalMin%60;
  const urgente=ms<60*60000;
  const texto=h>0?`${h}h ${m}min`:`${m}min`;
  return (
    <div style={{display:"inline-flex",alignItems:"center",gap:5,background:urgente?"rgba(220,38,38,0.15)":"rgba(217,119,6,0.15)",border:`1px solid ${urgente?"#dc2626":"#d97706"}`,borderRadius:999,padding:"3px 10px",fontSize:11,fontWeight:800,color:urgente?"#f87171":"#d97706",animation:urgente?"pulse-gold 1.2s ease-in-out infinite":"none",whiteSpace:"nowrap"}}>
      <Icon name="clock" size={11}/> {texto}
    </div>
  );
}
function MvpVote({confirmed=[],mvpVotes=[],currentUserId,gameDate,onVote,onRemoveVote,isPastGame=false,closedAt=null}) {
  // Só quem confirmou presença neste jogo é que pode votar — evita que
  // alguém que não jogou influencie o MVP.
  if(!confirmed.some(p=>p.id===currentUserId)) return null;
  const myVote=mvpVotes.find(v=>v.voter_id===currentUserId&&v.game_date===gameDate);
  // Até a votação fechar, toda a gente vê a lista e pode mudar o voto
  // (o trancamento de quem votou antes do fecho foi retirado a 10/12).
  const prazoFinal=isPastGame&&closedAt?new Date(new Date(closedAt).getTime()+12*3600*1000):null;
  const counts={};
  mvpVotes.filter(v=>v.game_date===gameDate).forEach(v=>{counts[v.voted_for_id]=(counts[v.voted_for_id]||0)+1;});
  const maxVotes=Math.max(...Object.values(counts),1);
  return (
    <div style={{marginBottom:14}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:8,flexWrap:"wrap",marginBottom:isPastGame?8:0}}>
        <p className="section-label" style={{margin:0}}><Icon name="star" size={12}/> {isPastGame?"MVP DA SEMANA PASSADA":"MVP DA SEMANA"}</p>
        {isPastGame&&<MvpCountdownBadge deadline={prazoFinal}/>}
      </div>
      <p style={{fontSize:11,color:"#98a290",margin:"0 0 8px"}}>🔒 O teu voto é secreto — só tu sabes em quem votaste.</p>
      <div style={{display:"flex",flexDirection:"column",gap:6}}>
        {/* A própria pessoa aparece na lista, mas a linha dela não é um botão.
            Antes era retirada da lista de vez, e o efeito era este: não podia
            votar em si (bem) mas também não conseguia ver se alguém tinha
            votado nela (mal) — ficava sem saber o resultado que mais lhe
            interessa. Continua a não poder votar em si própria; só passa a ver
            a contagem, como vê a dos outros. */}
        {!confirmed.some(p=>!p.is_guest&&p.id!==currentUserId)&&<p style={{fontSize:12,color:"#aab3a3",margin:"2px 0 4px"}}>Não há em quem votar — os convidados não entram na votação.</p>}
        {[...confirmed].filter(p=>!p.is_guest).sort((a,b)=>(counts[b.id]||0)-(counts[a.id]||0)||a.name.localeCompare(b.name,"pt")).map(p=>{
          const votes=counts[p.id]||0,isVoted=myVote?.voted_for_id===p.id;
          const souEu=p.id===currentUserId;
          const linha={display:"flex",alignItems:"center",gap:10,borderRadius:10,padding:"8px 12px",textAlign:"left",width:"100%"};
          const conteudo=(<>
            <Avatar player={p} size={28}/>
            <span style={{flex:1,fontSize:13,fontWeight:700,color:souEu?"#aab3a3":"white"}}>{p.name}{souEu&&" (tu)"}</span>
            <div style={{display:"flex",alignItems:"center",gap:6}}>
              <div style={{width:60,height:6,background:"#141414",borderRadius:99,overflow:"hidden"}}><div style={{width:`${(votes/maxVotes)*100}%`,height:"100%",background:"#d97706",borderRadius:99}}/></div>
              <span style={{fontSize:11,fontWeight:800,color:"#d97706",width:14}}>{votes}</span>
              {isVoted&&<span style={{fontSize:12}}>⭐</span>}
            </div>
          </>);
          if(souEu) return <div key={p.id} style={{...linha,background:"#101208",border:"2px dashed #262626"}}>{conteudo}</div>;
          return <button key={p.id} onClick={()=>onVote(p.id)} style={{...linha,background:isVoted?"rgba(217,119,6,0.15)":"#141414",border:`2px solid ${isVoted?"#d97706":"#262626"}`,cursor:"pointer"}}>{conteudo}</button>;
        })}
      </div>
      {myVote&&(
        <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:10,marginTop:8,flexWrap:"wrap"}}>
          <p style={{fontSize:11,color:"#aab3a3",margin:0}}>Votaste em {confirmed.find(p=>p.id===myVote.voted_for_id)?.name}</p>
          {onRemoveVote&&(
            <button onClick={()=>onRemoveVote(currentUserId)} style={{background:"transparent",border:"1px solid #262626",borderRadius:8,padding:"10px 14px",color:"#aab3a3",fontSize:11,fontWeight:700,cursor:"pointer"}}>
              Retirar voto
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// ── PIGGYBANK ─────────────────────────────────────────────────────────────────
function PiggyBankCard({piggybank,history,cost=3,groupId=null,isAdmin=false,showHero=true,rent=DEFAULT_RENT}) {
  const totalReceived=history.filter(g=>Number(g.collected)>0).reduce((s,g)=>s+(Number(g.collected)||0),0);
  const totalExpenses=history.filter(g=>Number(g.collected)<0).reduce((s,g)=>s+(Number(g.collected)||0),0);
  const gamesPlayed=history.filter(g=>g.players_count>0).length;
  const expenses=history.filter(g=>Number(g.collected)<0);
  return (
    <div style={{marginTop:16}}>
      {showHero&&<div style={{background:"#141414",border:"1px solid #262626",borderRadius:16,padding:"18px",marginBottom:8,color:"white",boxShadow:"0 2px 8px rgba(0,0,0,0.45)"}}>
        <div style={{fontSize:10,fontWeight:700,letterSpacing:1,color:"#aab3a3",marginBottom:6}}>SALDO ATUAL</div>
        <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:42,lineHeight:1,color:piggybank>=0?"#4ade80":"#f87171"}}>{piggybank>0?"+":""}{piggybank}€</div>
        <div style={{display:"flex",gap:16,marginTop:14,paddingTop:14,borderTop:"1px solid #262626"}}>
          <div><div style={{fontSize:10,color:"#aab3a3"}}>TOTAL RECEBIDO</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#4ade80"}}>+{totalReceived}€</div></div>
          <div><div style={{fontSize:10,color:"#aab3a3"}}>PAGO EM ALUGUER</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#f87171"}}>-{gamesPlayed*rent}€</div></div>
          {totalExpenses<0&&<div><div style={{fontSize:10,color:"#aab3a3"}}>DESPESAS</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#f87171"}}>{totalExpenses}€</div></div>}
          <div><div style={{fontSize:10,color:"#aab3a3"}}>JOGOS</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white"}}>{gamesPlayed}</div></div>
        </div>
      </div>}
      {!showHero&&<div style={{display:"flex",gap:16,flexWrap:"wrap",marginBottom:10}}>
        <div><div style={{fontSize:10,color:"#aab3a3"}}>TOTAL RECEBIDO</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#4ade80"}}>+{totalReceived}€</div></div>
        <div><div style={{fontSize:10,color:"#aab3a3"}}>PAGO EM ALUGUER</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#f87171"}}>-{gamesPlayed*rent}€</div></div>
        {totalExpenses<0&&<div><div style={{fontSize:10,color:"#aab3a3"}}>DESPESAS</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#f87171"}}>{totalExpenses}€</div></div>}
        <div><div style={{fontSize:10,color:"#aab3a3"}}>JOGOS</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white"}}>{gamesPlayed}</div></div>
      </div>}
      <div style={{fontSize:11,color:"#aab3a3",textAlign:"center",marginBottom:expenses.length>0?12:0}}>Cada jogo desconta {rent}€ do aluguer · {cost}€ por jogador</div>
      <TreasurerBalances groupId={groupId} isAdmin={isAdmin}/>
      {expenses.length>0&&<>
        <div style={{fontSize:10,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:6}}>🧾 DESPESAS</div>
        {expenses.map((e,i)=>(
          <div key={i} style={{background:"rgba(239,68,68,0.08)",border:"1px solid rgba(239,68,68,0.2)",borderRadius:10,padding:"10px 14px",marginBottom:6,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <div>
              <div style={{fontSize:12,color:"#aab3a3"}}>{e.description||"Despesa"}</div>
              <div style={{fontSize:10,color:"#98a290",marginTop:2}}>{new Date(e.date).toLocaleDateString("pt-PT",{day:"numeric",month:"short",year:"numeric"})}</div>
            </div>
            <span style={{fontSize:13,fontWeight:700,color:"#f87171"}}>{e.collected}€</span>
          </div>
        ))}
      </>}
    </div>
  );
}

// ── CONFIRMED LIST ───────────────────────────────────────────────────────────
function ConfirmedList({confirmed=[],onTogglePaid,isAdmin,debts=[],players=[],cost=3}) {
  if(!confirmed.length) return <p className="empty-msg">Ninguém confirmou ainda</p>;
  return (
    <div className="player-list">
      {confirmed.map((p,i)=>{
        const debt=debts.filter(d=>d.player_id===p.id).reduce((s,d)=>s+Number(d.amount),0);
        const pl=(players||[]).find(pl=>pl.id===p.id)||p;
        return (
          <div key={p.id} className={`list-row ${p.is_guest?"row-guest":""}`}>
            <span className="list-num">{i+1}</span><Avatar player={pl} size={28}/>
            <div className="list-info">
              <span className="list-name">{p.name}</span>
              {p.is_guest&&<span className="guest-sub">convidado de {p.invited_by}</span>}
              {/* Dívida de jogos anteriores: só interessa ao admin (que já a vê em "Dívidas"), não ao grupo inteiro junto ao "Deve {cost}€" deste jogo. */}
              {isAdmin&&debt>0&&<span style={{fontSize:10,color:"#dc2626",fontWeight:700}}>⚠️ deve {debt}€</span>}
            </div>
            {isAdmin?<button className={`paid-btn ${p.paid?"paid-yes":"paid-no"}`} onClick={()=>onTogglePaid(p.id)}>{p.paid?<><Icon name="check" size={11}/> Pago</>:`Deve ${cost}€`}</button>:<span className={`paid-chip ${p.paid?"paid-yes":"paid-no"}`}>{p.paid?"Pago ✓":`Deve ${cost}€`}</span>}
          </div>
        );
      })}
    </div>
  );
}

// ── FINANCAS VIEW ─────────────────────────────────────────────────────────────
// Lista, um a um, cada recebimento registado (pagamento de dívida antiga ou
// do próprio jogo da semana) — a "payments" guarda o que "debts" perde ao
// apagar a linha quando a dívida é paga, e o que "player_groups.paid" nunca
// guardou (só um booleano, sem data nem valor).
function PaymentsLedger({payments=[]}) {
  // Zero/estorno: um registo anulado depois de se confirmar que estava
  // errado — fica na base de dados (não dá para apagar nesta sessão), mas
  // não deve aparecer à malta.
  const validos=payments.filter(p=>Number(p.amount)>0);
  if(!validos.length) return null;
  // Agrupar por jogo em vez de uma lista corrida — "jogo de 7/10" é mais
  // fácil de conferir do que 45 linhas soltas por ordem de quando foram pagas.
  const semJogo="__sem_jogo__";
  const grupos={};
  validos.forEach(p=>{ const k=p.game_date||semJogo; (grupos[k]=grupos[k]||[]).push(p); });
  const chaves=Object.keys(grupos).sort((a,b)=>a===semJogo?1:b===semJogo?-1:b.localeCompare(a));
  return (
    <div style={{marginTop:14}}>
      <div style={{fontSize:10,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:6}}>✓ RECEBIMENTOS</div>
      <div style={{display:"flex",flexDirection:"column",gap:10}}>
        {chaves.map(k=>{
          const linhas=grupos[k].slice().sort((a,b)=>(a.payer_name||"").localeCompare(b.payer_name||""));
          const subtotal=eur(linhas.reduce((s,p)=>s+Number(p.amount),0));
          return (
            <div key={k}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",marginBottom:4,padding:"0 2px"}}>
                <span style={{fontSize:11,fontWeight:800,color:"#aab3a3",letterSpacing:0.5}}>{k===semJogo?"AVULSO":`JOGO DE ${new Date(k+"T00:00").toLocaleDateString("pt-PT",{day:"numeric",month:"short"}).toUpperCase()}`}</span>
                <span style={{fontSize:11,fontWeight:700,color:"#4ade80"}}>+{subtotal}€</span>
              </div>
              <div style={{display:"flex",flexDirection:"column",gap:4}}>
                {linhas.map(p=>(
                  <div key={p.id} style={{background:"rgba(30,168,81,0.08)",border:"1px solid rgba(30,168,81,0.2)",borderRadius:10,padding:"8px 14px",display:"flex",justifyContent:"space-between",alignItems:"center",gap:10}}>
                    <div style={{minWidth:0}}>
                      <div style={{fontSize:12,fontWeight:700,color:"white"}}>{p.payer_name||"Jogador"}</div>
                      <div style={{fontSize:10,color:"#98a290",marginTop:1}}>pago a {new Date(p.created_at).toLocaleDateString("pt-PT",{day:"numeric",month:"short"})}</div>
                    </div>
                    <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:16,color:"#4ade80",flexShrink:0}}>+{p.amount}€</span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// Gestão das dívidas do grupo, só para o admin: marcar como recebido,
// lembrar, registar uma dívida à mão. Vive em Finanças, junto do resto do
// dinheiro — antes era um separador à parte no ecrã do admin, e o dinheiro
// estava espalhado por cinco sítios.
function GestaoDividas({debts=[],members=[],players=[],currentUserId,onPayDebt,onAddDebt,onSendPush,mbwayNumber="",showToast=()=>{}}) {
  const [debtPlayer,setDebtPlayer]=useState("");
  const [debtAmount,setDebtAmount]=useState("");
  const [debtDesc,setDebtDesc]=useState("");
  const debtsByPlayer=(members||[]).map(m=>({...m,debts:(debts||[]).filter(d=>d.player_id===m.id),total:eur((debts||[]).filter(d=>d.player_id===m.id).reduce((s,d)=>s+Number(d.amount),0))})).filter(m=>m.total>0);
  return (
    <>
          <p className="section-label" style={{marginTop:8}}><Icon name="people" size={12}/> DÍVIDAS DO GRUPO</p>
          {debtsByPlayer.length===0&&<p className="empty-msg">🎉 Sem dívidas em aberto!</p>}
          {debtsByPlayer.length>0&&<BotaoAcaoWhatsApp emoji="💸" texto={debtsByPlayer.length===1?"Cobrar no grupo":`Cobrar os ${debtsByPlayer.length} no grupo`} mensagem={mensagemCobranca(debtsByPlayer,mbwayNumber)} style={{marginTop:0,marginBottom:12}}/>}
          {debtsByPlayer.map(m=>(
            <div key={m.id} style={{background:"rgba(249,115,22,0.1)",border:"2px solid #f97316",borderRadius:12,padding:12,marginBottom:10}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
                <div style={{display:"flex",alignItems:"center",gap:8}}><Avatar player={(players||[]).find(p=>p.id===m.id)||m} size={30}/><span style={{fontWeight:800,fontSize:14,color:"white"}}>{m.name}</span></div>
                <div style={{display:"flex",alignItems:"center",gap:6}}>
                  {/* Lembrar a dívida a si próprio não faz sentido. */}
                  {m.id!==currentUserId&&<BotaoLembrarDivida nome={m.name} total={m.total} phone={m.phone}/>}
                  {/* Convidados não têm conta nem notificações — só faz
                      sentido para quem pode mesmo receber. */}
                  {!m.is_guest&&m.id!==currentUserId&&<button onClick={async()=>{ const ok=await onSendPush("💸 Tens dívida em aberto",`Tens ${m.total}€ em aberto na Hoje Há Jogo.`,[m.id]); showToast(ok?"Notificação enviada ✓":"Não foi possível enviar a notificação",ok?"ok":"err"); }} aria-label={`Notificar ${m.name} da dívida`} title="Enviar notificação na app" style={{display:"flex",alignItems:"center",justifyContent:"center",padding:"6px 9px",background:"rgba(8,145,178,0.15)",border:"1px solid rgba(8,145,178,0.4)",borderRadius:8,color:"#0891b2",fontWeight:800,fontSize:11,cursor:"pointer"}}>🔔</button>}
                  <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:22,color:"#dc2626"}}>{m.total}€</span>
                </div>
              </div>
              {m.debts.map(d=><DebtRow key={d.id} debt={d} onPayDebt={onPayDebt} mbwayNumber={mbwayNumber}/>)}
              {m.debts.length>1&&<button onClick={async()=>{ if(await askConfirm(`Marcar as ${m.debts.length} dívidas de ${m.name} como recebidas?`,{confirmLabel:"Marcar todas"})) { for(const d of m.debts) await onPayDebt(d.id); } }} style={{width:"100%",marginTop:6,padding:"7px",borderRadius:8,border:"1px solid rgba(30,168,81,0.4)",background:"rgba(30,168,81,0.1)",color:"#4ade80",fontSize:11,fontWeight:700,cursor:"pointer"}}>✓ Marcar todas ({m.debts.length}) recebidas</button>}
            </div>
          ))}
          <p className="section-label" style={{marginTop:14}}>REGISTAR DÍVIDA MANUAL</p>
          <div style={{background:"#141414",border:"1px solid #262626",borderRadius:12,padding:12,display:"flex",flexDirection:"column",gap:8,marginBottom:14}}>
            <select className="text-input" value={debtPlayer} onChange={e=>setDebtPlayer(e.target.value)}>
              <option value="">Seleciona jogador...</option>
              {members.filter(m=>!m.is_admin).map(m=><option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
            <input className="text-input" type="number" placeholder="Valor (€)..." value={debtAmount} onChange={e=>setDebtAmount(e.target.value)}/>
            <input className="text-input" placeholder="Descrição..." value={debtDesc} onChange={e=>setDebtDesc(e.target.value)}/>
            <button className="btn-primary" onClick={()=>{const p=members.find(m=>m.id===Number(debtPlayer));if(!p||!debtAmount)return;onAddDebt(p.id,p.name,Number(debtAmount),debtDesc||"Dívida manual");setDebtPlayer("");setDebtAmount("");setDebtDesc("");}}><Icon name="plus" size={14}/> Registar</button>
          </div>
            </>
  );
}

function FinancasView({debts=[],members=[],players=[],player,onBack,mbwayNumber="",effectiveCost=3,piggybank=0,history=[],payments=[],groupId=null,rentPerGame=DEFAULT_RENT,isAdmin=false,onPayDebt,onAddDebt,onSendPush,showToast=()=>{}}) {
  const myDebts=debts.filter(d=>d.player_id===player.id);
  const myTotal=eur(myDebts.reduce((s,d)=>s+Number(d.amount),0));
  const othersDebts=(members||[]).filter(m=>m.id!==player.id).map(m=>({...m,total:eur(debts.filter(d=>d.player_id===m.id).reduce((s,d)=>s+Number(d.amount),0))})).filter(m=>m.total>0);
  return (
    <div className="screen">
      <div style={{background:"#141414",padding:"16px 16px 20px",borderBottom:"1px solid #262626"}}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <button className="field-nav-btn" onClick={onBack}><Icon name="left" size={14}/></button>
          <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white",letterSpacing:2}}>💸 FINANÇAS</span>
        </div>
      </div>
      <div className="body">
        <div style={{background:"linear-gradient(135deg,#0891b2,#0e7490)",borderRadius:14,padding:"16px",marginBottom:14,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{fontSize:10,fontWeight:700,color:"rgba(255,255,255,0.7)",letterSpacing:1}}>MEALHEIRO DO GRUPO</div>
            <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:36,color:piggybank>=0?"white":"#fecaca",lineHeight:1}}>{piggybank>0?"+":""}{piggybank}€</div>
          </div>
          <span style={{fontSize:36}}>💰</span>
        </div>
        {/* O admin vê as dele na lista do grupo, onde as pode gerir. */}
        {!isAdmin&&<><p className="section-label"><Icon name="warn" size={12}/> AS MINHAS DÍVIDAS</p>
        {myTotal===0
          ?<div style={{background:"rgba(30,168,81,0.1)",border:"1px solid rgba(30,168,81,0.3)",borderRadius:12,padding:"16px",textAlign:"center",marginBottom:14}}>
            <div style={{fontSize:24,marginBottom:6}}>🎉</div>
            <div style={{fontSize:13,fontWeight:700,color:"#4ade80"}}>Não deves nada!</div>
          </div>
          :<div style={{marginBottom:14}}>
            <div style={{background:"rgba(239,68,68,0.1)",border:"2px solid #dc2626",borderRadius:14,padding:"14px",marginBottom:8}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
                <span style={{fontSize:13,fontWeight:700,color:"white"}}>Total em dívida</span>
                <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"#f87171"}}>{myTotal}€</span>
              </div>
              {myDebts.map(d=><div key={d.id} style={{background:"rgba(0,0,0,0.2)",borderRadius:8,padding:"8px 12px",marginBottom:6,display:"flex",justifyContent:"space-between"}}>
                <span style={{fontSize:12,color:"#aab3a3"}}>{descDivida(d.description)}</span>
                <span style={{fontSize:12,fontWeight:700,color:"#f87171"}}>{d.amount}€</span>
              </div>)}
              {myDebts.some(d=>convidadoDaDivida(d.description))&&<div style={{display:"flex",flexWrap:"wrap",gap:8}}>
                {myDebts.filter(d=>convidadoDaDivida(d.description)).map(d=><BotaoPedirConvidado key={d.id} debt={d} mbwayNumber={mbwayNumber}/>)}
              </div>}
            </div>
            {mbwayNumber&&<MBWayButton number={mbwayNumber} amount={myTotal}/>}
            {!mbwayNumber&&myTotal>0&&<div style={{background:"rgba(251,191,36,0.1)",border:"1px solid rgba(251,191,36,0.3)",borderRadius:10,padding:"10px 14px",marginTop:8,fontSize:12,color:"#fbbf24"}}>
              💡 Para pagar via MBWay, pede ao teu admin para configurar o número.
            </div>}
          </div>}</>}
        {isAdmin
          ?<GestaoDividas debts={debts} members={members} players={players} currentUserId={player.id} onPayDebt={onPayDebt} onAddDebt={onAddDebt} onSendPush={onSendPush} mbwayNumber={mbwayNumber} showToast={showToast}/>
          :othersDebts.length>0&&<>
          <p className="section-label" style={{marginTop:8}}><Icon name="people" size={12}/> DÍVIDAS DO GRUPO</p>
          <div style={{display:"flex",flexDirection:"column",gap:6,marginBottom:14}}>
            {othersDebts.map(m=><div key={m.id} style={{display:"flex",alignItems:"center",gap:10,background:"#141414",border:"1px solid #262626",borderRadius:10,padding:"10px 14px"}}>
              <Avatar player={m} size={28}/>
              <span style={{flex:1,fontSize:13,fontWeight:700,color:"white"}}>{m.name}</span>
              <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#f87171"}}>{m.total}€</span>
            </div>)}
          </div>
        </>}
        <ExpandableSection icon="💰" title="Mealheiro detalhado" subtitle="Histórico financeiro completo">
          <PiggyBankCard piggybank={piggybank} history={history} cost={effectiveCost} groupId={groupId} isAdmin={player?.is_admin||false} showHero={false} rent={rentPerGame}/>
          <PaymentsLedger payments={payments}/>
        </ExpandableSection>
        {isAdmin&&<ExpandableSection icon="🧾" title="Despesas e mealheiro" subtitle="Registar uma despesa ou reiniciar o mealheiro">
          <RegistarDespesaButton groupId={groupId} showToast={showToast} reloadAll={()=>window.location.reload()}/>
          <ReiniciarMealheiroButton groupId={groupId} showToast={showToast} reloadAll={()=>window.location.reload()}/>
        </ExpandableSection>}
        {!isAdmin&&othersDebts.length===0&&myTotal===0&&<div style={{textAlign:"center",paddingTop:10,color:"#aab3a3",fontSize:13}}>🎉 O grupo está quite!</div>}
      </div>
    </div>
  );
}

// ── DEBTS VIEW ───────────────────────────────────────────────────────────────
function StatsView({tabInicial="pessoal",members=[],history=[],debts=[],mvpVotes=[],player,onBack,piggybank=0,effectiveCost=3,groupId=null,attendance=[],rentPerGame=DEFAULT_RENT}) {
  const [tab,setTab]=useState(tabInicial);
  // MVPs de sempre: todas as épocas, não volta a zero ao fechar a época.
  const [mvpSempre,setMvpSempre]=useState(null);
  useEffect(()=>{ if(!groupId) return; supabase.from("game_history").select("mvp_name").eq("group_id",groupId).gt("players_count",0).not("mvp_name","is",null).then(({data})=>{ if(!data) return; const c={}; data.forEach(g=>{c[g.mvp_name]=(c[g.mvp_name]||0)+1;}); setMvpSempre(c); }); },[groupId]);
  const mvpCounts={};
  history.forEach(g=>{if(g.mvp_name)mvpCounts[g.mvp_name]=(mvpCounts[g.mvp_name]||0)+1;});
  // Contam só os jogos a sério. O histórico leva também uma linha por cada
  // dívida paga, com zero jogadores, criada só para registar o dinheiro — e
  // contá-las aqui fazia a percentagem de presenças de toda a gente cair por
  // cada acerto de contas do grupo.
  const totalGames=history.filter(g=>g.players_count>0).length;
  const ranked=[...members].filter(p=>!p.is_guest).sort((a,b)=>(b.total_games||0)-(a.total_games||0));
  const myDebt=debts.filter(d=>d.player_id===player.id).reduce((s,d)=>s+Number(d.amount),0);
  const myPct=totalGames>0?Math.round(((player.total_games||0)/totalGames)*100):0;
  const myMvps=mvpCounts[player.name]||0;
  const winRows=computeWins(attendance,history);
  const myWin=winRows.find(r=>r.player_id===player.id)||{played:0,wins:0};
  const myWinPct=myWin.played>0?Math.round(myWin.wins/myWin.played*100):0;
  const stats=[{icon:"⚽",label:"Jogos",value:player.total_games||0,color:"#4ade80"},{icon:"⭐",label:"MVPs",value:myMvps,color:"#d97706"},{icon:"📈",label:"Presença",value:`${myPct}%`,color:"#ffffff"},{icon:"🔥",label:"Série Atual",value:player.current_streak||0,color:"#dc2626"},{icon:"🏆",label:"Melhor Série",value:player.best_streak||0,color:"#7c3aed"},{icon:"💰",label:"Total Pago",value:`${player.total_paid||0}€`,color:"#0891b2"},{icon:"✅",label:"Vitórias",value:myWin.wins,color:"#16a34a"},{icon:"🎯",label:"% Vitórias",value:myWin.played>0?`${myWinPct}%`:"—",color:"#d4af37"}];
  return (
    <div className="screen">
      <div style={{background:"#141414",padding:"16px 16px 14px",borderBottom:"1px solid #262626"}}>
        <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:12}}>
          <button className="field-nav-btn" onClick={onBack} aria-label="Voltar"><Icon name="left" size={14}/></button>
          <Avatar player={player} size={36}/>
          <div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white",letterSpacing:2}}>{player.name}</div><div style={{fontSize:11,color:"#aab3a3"}}>{player.is_admin?"Admin ★":`${["GR","Guarda-Redes"].includes(player.position)?"🧤":"⚽"} ${player.position||"Polivalente"}`}{myDebt>0?` · ⚠️ ${myDebt}€ em dívida`:""}</div></div>
        </div>
        <div className="tabs" style={{marginBottom:0}}>
          {[["pessoal","⚽ Pessoal"],["grupo","🏆 Grupo"],["epocas","🏁 Épocas"]].map(([k,l])=>(
            <button key={k} className={`tab ${tab===k?"tab-active":""}`} onClick={()=>setTab(k)} style={{fontSize:11}}>{l}</button>
          ))}
        </div>
      </div>
      <div className="body">
        {tab==="pessoal"&&<>
          {/* Stats grid sempre visível */}
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:8,marginBottom:12}}>
            {stats.map((s,i)=><div key={i} style={{background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"14px 8px",textAlign:"center"}}><div style={{fontSize:20,marginBottom:6}}>{s.icon}</div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:s.color,lineHeight:1}}>{s.value}</div><div style={{fontSize:10.5,color:"#aab3a3",fontWeight:700,letterSpacing:1,marginTop:4}}>{s.label}</div></div>)}
          </div>
          {mvpSempre&&<div style={{background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"12px 14px",marginBottom:12,display:"flex",alignItems:"center",justifyContent:"space-between"}}>
            <span style={{color:"#aab3a3",fontSize:13,fontWeight:700}}>⭐ MVPs de sempre</span>
            <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:24,color:"#d97706"}}>{mvpSempre[player.name]||0}</span>
          </div>}
          {/* Conquistas sempre visível */}
          <BadgesCard player={player} history={history} attendance={attendance}/>
          {/* Histórico pessoal expansível */}
          <ExpandableSection icon="📋" title="Os meus jogos" subtitle="Histórico de presenças">
            <HistoricoPessoalCard player={player} attendance={attendance} history={history}/>
          </ExpandableSection>
        </>}
        {tab==="grupo"&&<>
          <ExpandableSection icon="🏆" title="Ranking" subtitle="Classificação de presenças">
            <ExpandableRanking ranked={ranked} mvpCounts={mvpCounts} totalGames={totalGames} currentPlayer={player}/>
          </ExpandableSection>
          <ExpandableSection icon="✅" title="Vitórias" subtitle="Quem ganha mais">
            <RankingVitorias rows={winRows} currentPlayer={player}/>
          </ExpandableSection>
          <ExpandableSection icon="⭐" title="Hall of Fame" subtitle="MVPs da época">
            <HallOfFameMVP history={history} members={members}/>
          </ExpandableSection>
          <ExpandableSection icon="🌟" title="MVPs de sempre" subtitle="Todas as épocas">
            {!mvpSempre?<div style={{color:"#aab3a3",fontSize:13,padding:8}}>A carregar...</div>
            :Object.keys(mvpSempre).length===0?<div style={{color:"#aab3a3",fontSize:13,padding:8}}>Ainda não há MVPs.</div>
            :<div style={{display:"flex",flexDirection:"column",gap:6}}>{Object.entries(mvpSempre).sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([n,c],i,arr)=>{ const pos=arr.findIndex(x=>x[1]===c)+1; const eu=n===player.name; return (
              <div key={n} style={{display:"flex",alignItems:"center",gap:10,background:eu?"rgba(74,222,128,0.08)":"#0a0b08",border:`1px solid ${eu?"rgba(74,222,128,0.35)":"#262626"}`,borderRadius:10,padding:"8px 12px"}}>
                <span style={{width:22,color:pos===1?"#d4af37":"#aab3a3",fontWeight:800,fontSize:13}}>{pos}.</span>
                <span style={{flex:1,color:"white",fontSize:14,fontWeight:eu?800:600}}>{n}</span>
                <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#d97706"}}>⭐ {c}</span>
              </div>); })}</div>}
          </ExpandableSection>
          <ExpandableSection icon="💰" title="Mealheiro" subtitle="Saldo financeiro do grupo">
            <GraficoMealheiro history={history} rent={rentPerGame}/>
            <PiggyBankCard piggybank={piggybank} history={history} cost={effectiveCost} groupId={groupId} isAdmin={player?.is_admin||false} rent={rentPerGame}/>
          </ExpandableSection>
        </>}
        {tab==="epocas"&&<SeasonStatsCard player={player} groupId={groupId}/>}
      </div>
    </div>
  );
}

// ── VITÓRIAS ─────────────────────────────────────────────────────────────────
function computeWins(attendance=[],history=[]){
  const winner={};
  const todos=new Set();
  history.forEach(h=>{ if(h.winner_team) winner[h.date]=h.winner_team; if(h.vitoria_todos) todos.add(h.date); });
  const map={};
  attendance.forEach(a=>{
    if(!a.team||a.team==="SUB"||!winner[a.game_date]) return;
    const r=map[a.player_id]||(map[a.player_id]={player_id:a.player_id,name:a.player_name,played:0,wins:0});
    r.played++; if(a.team===winner[a.game_date]||todos.has(a.game_date)) r.wins++;
  });
  return Object.values(map).sort((a,b)=>b.wins-a.wins||(b.wins/b.played)-(a.wins/a.played));
}
function RankingVitorias({rows=[],currentPlayer}){
  if(rows.length===0) return <div className="empty-msg">Ainda sem jogos com equipas e vencedor registados.</div>;
  return (
    <div style={{display:"flex",flexDirection:"column",gap:5}}>
      {rows.map((r,i)=>{
        const pct=Math.round(r.wins/r.played*100); const me=r.player_id===currentPlayer?.id;
        return (<div key={r.player_id} className="list-row" style={me?{borderColor:"#d4af37"}:{}}>
          <span className="list-num">{i+1}</span>
          <div className="list-info"><span className="list-name">{r.name}</span><span style={{fontSize:10,color:"#6b7280"}}>{r.wins} vitórias em {r.played} jogos</span></div>
          <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#4ade80"}}>{pct}%</span>
        </div>);
      })}
    </div>
  );
}

// ── HISTORICO PESSOAL CARD ────────────────────────────────────────────────────
function HistoricoPessoalCard({player, attendance=[], history=[]}) {
  const myGames = attendance
    .filter(a=>a.player_id===player.id)
    .map(a=>({
      ...a,
      gameInfo: history.find(h=>h.date===a.game_date)
    }))
    .sort((a,b)=>new Date(b.game_date)-new Date(a.game_date));

  if(myGames.length===0) return (
    <div style={{textAlign:"center",padding:"24px 0",color:"#98a290",fontSize:13}}>
      <div style={{fontSize:32,marginBottom:8}}>📋</div>
      Ainda não há jogos registados
    </div>
  );

  return (
    <div style={{display:"flex",flexDirection:"column",gap:8}}>
      {myGames.map((g,i)=>(
        <div key={i} style={{background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"12px 14px",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div>
            <div style={{fontSize:13,fontWeight:700,color:"white"}}>
              {new Date(g.game_date).toLocaleDateString("pt-PT",{weekday:"short",day:"numeric",month:"short",year:"numeric"})}
            </div>
            {g.gameInfo?.winner_team&&<div style={{fontSize:11,color:"#93c5fd",marginTop:2}}>🏆 Equipa {g.gameInfo.winner_team} venceu</div>}
          </div>
          <div style={{textAlign:"right"}}>
            {g.gameInfo?.players_count&&<div style={{fontSize:11,color:"#98a290"}}>{g.gameInfo.players_count} jogadores</div>}
            <div style={{fontSize:11,color:"#4ade80",fontWeight:700,marginTop:2}}>✓ Presente</div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── TREASURER BALANCES ────────────────────────────────────────────────────────
function TreasurerBalances({groupId, isAdmin=false}) {
  const [balances, setBalances] = useState([]);

  useEffect(()=>{
    if(!groupId) return;
    supabase.from("treasurer_balances")
      .select("*")
      .eq("group_id", groupId)
      .eq("confirmed", false)
      .order("created_at", {ascending:false})
      .then(({data})=>{ if(data&&data.length>0) setBalances(data); });
  },[groupId]);

  if(balances.length===0) return null;

  return (
    <div style={{marginBottom:12}}>
      <div style={{fontSize:10,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:6}}>💰 SALDOS PENDENTES DOS TESOUREIROS</div>
      {balances.map((b,i)=>(
        <div key={i} style={{background:"rgba(212,175,55,0.08)",border:"1px solid rgba(212,175,55,0.2)",borderRadius:10,padding:"10px 14px",marginBottom:6}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <div>
              <div style={{fontSize:12,fontWeight:700,color:"#d4af37"}}>{b.treasurer_name}</div>
              <div style={{fontSize:10,color:"#aab3a3"}}>Jogo de {new Date(b.game_date).toLocaleDateString("pt-PT",{day:"numeric",month:"short"})}</div>
            </div>
            <div style={{textAlign:"right"}}>
              <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#d4af37"}}>{b.amount}€</div>
              {b.transferred&&!b.confirmed&&isAdmin&&(
                <button onClick={async()=>{
                  await supabase.from("treasurer_balances").update({confirmed:true}).eq("id",b.id);
                  setBalances(prev=>prev.filter(x=>x.id!==b.id));
                }} style={{fontSize:10,padding:"3px 8px",borderRadius:6,border:"1px solid #1ea851",background:"rgba(30,168,81,0.15)",color:"#4ade80",cursor:"pointer",fontWeight:700}}>
                  ✓ Confirmar recebido
                </button>
              )}
              {b.transferred&&<div style={{fontSize:10,color:"#4ade80",marginTop:2}}>✓ Transferido</div>}
              {!b.transferred&&<div style={{fontSize:10,color:"#f87171",marginTop:2}}>⏳ Por transferir</div>}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// ── TREASURER PANEL ───────────────────────────────────────────────────────────
function TreasurerPanel({confirmed, players, gameInfo, debts, piggybank, effectiveCost, groupId, showToast, setView, player}) {
  const [showTransfer, setShowTransfer] = useState(false);
  const [transferAmount, setTransferAmount] = useState("");
  const [loading, setLoading] = useState(false);

  const myCollected = confirmed.filter(p=>p.paid).length * effectiveCost;

  const handleTogglePaid = async(playerId) => {
    const p = players.find(pl=>pl.id===playerId);
    if(!p) return;
    const gid=groupId||gameInfo.group_id;
    const novoPago=!p.paid;
    const{error}=await supabase.from("player_groups").update({paid:novoPago}).eq("player_id",playerId).eq("group_id",gid);
    if(error){ showToast("Não foi possível atualizar o pagamento","err"); return; }
    // Igual ao togglePaid do admin: o mealheiro detalhado acompanha o "pago".
    if(novoPago) await supabase.from("payments").insert({group_id:gid,debtor_id:playerId,debtor_name:p.name,payer_id:playerId,payer_name:p.name,amount:effectiveCost,status:"pago",game_date:gameInfo.date});
    else await supabase.from("payments").delete().eq("group_id",gid).eq("payer_id",playerId).eq("game_date",gameInfo.date);
  };

  const handleTransfer = async() => {
    if(!transferAmount) return;
    setLoading(true);
    await supabase.from("treasurer_balances").insert({
      group_id: groupId||gameInfo.group_id,
      game_date: gameInfo.date,
      treasurer_id: player?.id||0,
      treasurer_name: player?.name||"Tesoureiro",
      amount: Number(transferAmount),
      transferred: true,
      confirmed: false,
    });
    showToast("Transferência registada ✓");
    setShowTransfer(false);
    setTransferAmount("");
    setLoading(false);
  };

  return (
    <div style={{background:"rgba(212,175,55,0.08)",border:"2px solid rgba(212,175,55,0.3)",borderRadius:14,padding:14,marginTop:8}}>
      <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:12}}>
        <span style={{fontSize:20}}>💰</span>
        <div>
          <div style={{fontSize:13,fontWeight:800,color:"#d4af37"}}>És o Tesoureiro deste jogo</div>
          <div style={{fontSize:11,color:"#aab3a3"}}>Recolhido até agora: {myCollected}€</div>
        </div>
      </div>
      {/* Lista de pagamentos */}
      <div style={{marginBottom:10}}>
        <div style={{fontSize:10,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:6}}>PAGAMENTOS</div>
        {confirmed.map(p=>(
          <div key={p.id} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 0",borderBottom:"1px solid #262626"}}>
            <Avatar player={p} size={24}/>
            <span style={{flex:1,fontSize:12,color:"white"}}>{p.name}</span>
            <button onClick={()=>handleTogglePaid(p.id)} style={{padding:"4px 10px",borderRadius:8,border:`1px solid ${p.paid?"#1ea851":"#262626"}`,background:p.paid?"rgba(30,168,81,0.15)":"#141414",color:p.paid?"#4ade80":"#aab3a3",fontSize:11,fontWeight:700,cursor:"pointer"}}>
              {p.paid?"✓ Pago":"Não pagou"}
            </button>
          </div>
        ))}
      </div>
      {/* Transferir para admin */}
      {(!showTransfer
        ?<button onClick={()=>setShowTransfer(true)} style={{width:"100%",padding:"10px",background:"#d4af37",border:"none",borderRadius:10,color:"#0a0b08",fontWeight:800,fontSize:12,cursor:"pointer"}}>
          💸 Registar transferência para o admin
        </button>
        :<div>
          <div style={{fontSize:11,color:"#aab3a3",marginBottom:4}}>Valor transferido (€)</div>
          <div style={{display:"flex",gap:6}}>
            <input className="text-input" type="number" value={transferAmount} onChange={e=>setTransferAmount(e.target.value)} placeholder={String(myCollected)} style={{flex:1,marginBottom:0}}/>
            <button onClick={handleTransfer} disabled={loading} style={{padding:"8px 14px",background:"#d4af37",border:"none",borderRadius:8,color:"#0a0b08",fontWeight:800,fontSize:12,cursor:"pointer"}}>
              {loading?"...":"✓"}
            </button>
            <button onClick={()=>setShowTransfer(false)} style={{padding:"8px 12px",background:"#262626",border:"none",borderRadius:8,color:"#aab3a3",fontSize:12,cursor:"pointer"}}>✕</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── BADGES CARD ───────────────────────────────────────────────────────────────
function BadgesCard({player, history=[], attendance=[]}) {
  // As conquistas são para sempre: somam as épocas já fechadas à época atual.
  const [passado,setPassado]=useState({jogos:0,serie:0});
  useEffect(()=>{ if(!player?.id) return; supabase.from("season_stats").select("total_games,best_streak").eq("player_id",player.id).then(({data})=>{ if(data) setPassado({jogos:data.reduce((t,r)=>t+(r.total_games||0),0),serie:Math.max(0,...data.map(r=>r.best_streak||0))}); }); },[player?.id]);
  const totalGames = (player.total_games||0)+passado.jogos;
  const bestStreak = Math.max(player.best_streak||0,passado.serie);
  const myAttendance = attendance.filter(a=>a.player_id===player.id);

  const badges = [
    {id:"first",icon:"⚽",label:"Primeiro Jogo",desc:"Jogaste o teu primeiro jogo",earned:totalGames>=1},
    {id:"5games",icon:"🔥",label:"5 Jogos",desc:"Jogaste 5 jogos",earned:totalGames>=5},
    {id:"10games",icon:"💪",label:"10 Jogos",desc:"Jogaste 10 jogos",earned:totalGames>=10},
    {id:"25games",icon:"🏅",label:"25 Jogos",desc:"Jogaste 25 jogos",earned:totalGames>=25},
    {id:"50games",icon:"🏆",label:"50 Jogos",desc:"Jogaste 50 jogos",earned:totalGames>=50},
    {id:"streak3",icon:"🔥",label:"Série de 3",desc:"3 jogos seguidos",earned:bestStreak>=3},
    {id:"streak5",icon:"⚡",label:"Série de 5",desc:"5 jogos seguidos",earned:bestStreak>=5},
    {id:"streak10",icon:"👑",label:"Série de 10",desc:"10 jogos seguidos",earned:bestStreak>=10},
  ];

  const earned = badges.filter(b=>b.earned);
  const locked = badges.filter(b=>!b.earned);

  return (
    <div style={{marginBottom:14}}>
      <div style={{fontSize:10.5,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:8}}>🏅 CONQUISTAS</div>
      {earned.length===0
        ?<div style={{fontSize:12,color:"#98a290",padding:"6px 0"}}>Ainda sem conquistas — a primeira sai já no teu primeiro jogo.</div>
        :<div style={{display:"flex",flexWrap:"wrap",gap:6,marginBottom:locked.length>0?8:0}}>
          {earned.map(b=>(
            <div key={b.id} title={b.desc} style={{background:"rgba(74,222,128,0.15)",border:"1px solid rgba(74,222,128,0.4)",borderRadius:10,padding:"6px 10px",display:"flex",alignItems:"center",gap:6}}>
              <span style={{fontSize:16}}>{b.icon}</span>
              <span style={{fontSize:11,fontWeight:700,color:"#4ade80"}}>{b.label}</span>
            </div>
          ))}
        </div>
      }
      {locked.length>0&&<div style={{display:"flex",flexWrap:"wrap",gap:6}}>
        {locked.map(b=>(
          <div key={b.id} title={b.desc} style={{background:"#141414",border:"1px solid #262626",borderRadius:10,padding:"6px 10px",display:"flex",alignItems:"center",gap:6,opacity:0.4}}>
            <span style={{fontSize:16,filter:"grayscale(1)"}}>{b.icon}</span>
            <span style={{fontSize:11,fontWeight:700,color:"#98a290"}}>{b.label}</span>
          </div>
        ))}
      </div>}
    </div>
  );
}

// ── GRÁFICO MEALHEIRO ─────────────────────────────────────────────────────────
function GraficoMealheiro({history=[], rent=DEFAULT_RENT}) {
  const jogos = history.filter(h=>h.players_count>0);
  if(jogos.length<2) return <div style={{textAlign:"center",padding:"20px 0",color:"#98a290",fontSize:12}}>Precisa de pelo menos 2 jogos para mostrar o gráfico</div>;

  // Agrupado pela data real em que o dinheiro entrou (closed_at), não pela
  // data do jogo a que um pagamento avulso diz respeito — um pré-pagamento
  // fechado hoje para o jogo da próxima semana não pode aparecer no futuro
  // neste gráfico. Isto também garante que o saldo acumulado fecha sempre
  // com o saldo do mealheiro, mesmo com pagamentos fora de um jogo.
  const porData = {};
  history.forEach(h=>{
    const chave = (h.closed_at ? new Date(h.closed_at) : new Date(h.date)).toISOString().slice(0,10);
    porData[chave] = (porData[chave]||0) + Number(h.collected||0) - (h.players_count>0 ? Number(rent) : 0);
  });

  let saldo = 0;
  const data = Object.keys(porData).sort().map(chave=>{
    saldo += porData[chave];
    return {
      date: new Date(chave).toLocaleDateString("pt-PT",{day:"numeric",month:"short"}),
      saldo: Math.round(saldo*100)/100,
    };
  });

  // Com poucos pontos, uma linha entre eles não mostra uma tendência — é só
  // um traço. Abaixo de 5, uma lista "data -> saldo" diz o mesmo sem fingir
  // uma evolução que ainda não existe; o gráfico completo só entra quando
  // há dados suficientes para uma linha fazer sentido.
  return (
    <div style={{marginTop:8}}>
      <div style={{fontSize:10.5,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:8}}>EVOLUÇÃO DO SALDO (€)</div>
      {data.length<5 ? (
        <div style={{display:"flex",flexDirection:"column",gap:6}}>
          {data.map((d,i)=>(
            <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",background:"#141414",border:"1px solid #262626",borderRadius:10,padding:"8px 12px"}}>
              <span style={{fontSize:12,color:"#aab3a3"}}>{d.date}</span>
              <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:16,color:d.saldo>=0?"#4ade80":"#f87171"}}>{d.saldo>0?"+":""}{d.saldo}€</span>
            </div>
          ))}
        </div>
      ) : (
        <Grafico data={data} altura={160} eixoX="date" valor="saldo" cor="#1ea851" corEixo="#98a290" rotulo="Saldo" sufixo="€"/>
      )}
    </div>
  );
}

// ── GRÁFICO PRESENÇAS PESSOAIS ────────────────────────────────────────────────
function GraficoPresencas({player, attendance=[]}) {
  const myGames = attendance.filter(a=>a.player_id===player.id);
  if(myGames.length<2) return <div style={{textAlign:"center",padding:"20px 0",color:"#98a290",fontSize:12}}>Ainda não há jogos suficientes</div>;

  const byMonth = {};
  myGames.forEach(a=>{
    const d = new Date(a.game_date);
    const key = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
    const label = d.toLocaleDateString("pt-PT",{month:"short",year:"2-digit"});
    if(!byMonth[key]) byMonth[key]={label,jogos:0};
    byMonth[key].jogos++;
  });
  const data = Object.values(byMonth).slice(-6);

  return (
    <div style={{marginTop:8}}>
      <div style={{fontSize:10.5,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:8}}>PRESENÇAS POR MÊS</div>
      <Grafico data={data} altura={140} eixoX="label" valor="jogos" cor="#4ade80" rotulo="Jogos" inteiros/>
    </div>
  );
}

// ── GRÁFICO RANKING ───────────────────────────────────────────────────────────
function GraficoRanking({members=[], currentPlayer}) {
  const data = [...members].filter(p=>!p.is_guest&&(p.total_games||0)>0)
    .sort((a,b)=>(b.total_games||0)-(a.total_games||0))
    .slice(0,8)
    .map(p=>({name:p.name.split(" ")[0],jogos:p.total_games||0,isMe:p.id===currentPlayer?.id}));

  if(data.length===0) return <div style={{textAlign:"center",padding:"20px 0",color:"#98a290",fontSize:12}}>Ainda não há jogos registados</div>;

  return (
    <div style={{marginTop:8}}>
      <div style={{fontSize:10.5,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:8}}>JOGOS POR JOGADOR</div>
      <Grafico data={data} altura={160} eixoX="name" valor="jogos" cor="#4ade80" rotulo="Jogos" inteiros destacarMeu/>
    </div>
  );
}

// ── SEASON STATS VIEW ────────────────────────────────────────────────────────
function SeasonStatsCard({player, groupId}) {
  const [jornais,setJornais]=useState({}); const [aPartilhar,setAPartilhar]=useState(false);
  useEffect(()=>{ if(!groupId) return; supabase.from("epoca_jornais").select("season,image_url").eq("group_id",groupId).then(({data})=>{ if(data) setJornais(Object.fromEntries(data.map(j=>[j.season,j.image_url]))); }); },[groupId]);
  const partilharJornal=async(url,season)=>{
    setAPartilhar(true);
    try{
      const blob=await (await fetch(url)).blob(); const f=new File([blob],`apito-final-epoca-${season}.jpg`,{type:"image/jpeg"});
      if(navigator.canShare?.({files:[f]})) await navigator.share({files:[f],text:`📰 O Apito Final — Balanço da época ${season}`}).catch(()=>{});
      else{ const a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download=f.name; a.click(); }
    } finally { setAPartilhar(false); }
  };
  const [seasons, setSeasons] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);

  useEffect(()=>{
    if(!player||!groupId) return;
    supabase.from("season_stats")
      .select("*")
      .eq("player_id", player.id)
      .eq("group_id", groupId)
      .order("season", {ascending:false})
      .then(({data,error})=>{ setLoading(false); if(error){ setLoadError(true); return; } if(data) setSeasons(data); });
  },[player?.id, groupId]);

  if(loading) return null;
  if(loadError) return (
    <div style={{textAlign:"center",padding:"24px 0",color:"#f87171",fontSize:13}}>
      Não foi possível carregar as épocas anteriores. Tenta outra vez mais tarde.
    </div>
  );
  if(seasons.length===0) return (
    <div style={{textAlign:"center",padding:"32px 20px",display:"flex",flexDirection:"column",alignItems:"center",gap:8}}>
      <span style={{fontSize:28}}>🏁</span>
      <span style={{color:"#aab3a3",fontSize:13,fontWeight:600}}>Ainda não fechaste nenhuma época</span>
      <span style={{color:"#98a290",fontSize:11}}>Quando uma época terminar, fica aqui o resumo</span>
    </div>
  );

  return (
    <div style={{display:"flex",flexDirection:"column",gap:10}}>
      {seasons.map((s,i)=>(<Fragment key={i}>
        {jornais[s.season]&&<div style={{marginBottom:10}}>
          <img src={jornais[s.season]} alt={`O Apito Final — Balanço da época ${s.season}`} style={{width:"100%",display:"block",borderRadius:4,boxShadow:"0 6px 20px rgba(0,0,0,.5)"}}/>
          <button onClick={()=>partilharJornal(jornais[s.season],s.season)} disabled={aPartilhar} style={{width:"100%",marginTop:8,padding:10,border:"none",borderRadius:10,background:"#ecdfc0",color:"#2a2118",fontWeight:800,fontSize:14,cursor:"pointer"}}>{aPartilhar?"A preparar...":"📰 Partilhar o jornal da época"}</button>
        </div>}
        <div style={{background:"#141414",border:"1px solid #262626",borderRadius:14,padding:"14px 16px"}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
            <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white",letterSpacing:2}}>🏁 {s.season}</div>
            {s.mvp_count>0&&<span style={{background:"rgba(74,222,128,0.15)",color:"#4ade80",fontSize:11,fontWeight:700,padding:"2px 8px",borderRadius:20}}>⭐ {s.mvp_count}x MVP</span>}
          </div>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
            {[
              {icon:"⚽",value:s.total_games,label:"Jogos"},
              {icon:"🏆",value:s.wins||0,label:"Vitórias"},
              {icon:"🔥",value:s.best_streak,label:"Melhor Série"},
              {icon:"💰",value:s.total_paid+"€",label:"Total Pago"},
            ].map((stat,j)=>(
              <div key={j} style={{background:"#0a0b08",borderRadius:10,padding:"10px 6px",textAlign:"center"}}>
                <div style={{fontSize:18,marginBottom:4}}>{stat.icon}</div>
                <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:22,color:"white"}}>{stat.value}</div>
                <div style={{fontSize:10.5,color:"#aab3a3",fontWeight:700,letterSpacing:1}}>{stat.label}</div>
              </div>
            ))}
          </div>
        </div>
      </Fragment>))}
    </div>
  );
}

// ── ZONA VIEW ────────────────────────────────────────────────────────────────
const CONCELHOS_PT = ["Amadora","Almada","Barreiro","Cascais","Lisboa","Loures","Mafra","Moita","Montijo","Odivelas","Oeiras","Palmela","Seixal","Sesimbra","Setúbal","Sintra","Vila Franca de Xira","Braga","Guimarães","Porto","Matosinhos","Gaia","Maia","Gondomar","Valongo","Coimbra","Aveiro","Leiria","Viseu","Évora","Faro","Funchal","Ponta Delgada","Outro"];

function temMensagemNaoLida(messages, groupId, playerId) {
  if(!messages.length || !groupId) return false;
  const ultima = messages[messages.length-1];
  if(ultima.player_id===playerId) return false;
  try {
    const visto = Number(localStorage.getItem(`chat_visto_${groupId}_${playerId}`)||0);
    return new Date(ultima.created_at).getTime() > visto;
  } catch(e){ return false; }
}
function marcarChatVisto(groupId, playerId) {
  if(!groupId) return;
  try { localStorage.setItem(`chat_visto_${groupId}_${playerId}`, String(Date.now())); } catch(e){}
}

// ── CHAT VIEW ────────────────────────────────────────────────────────────────
function ChatView({messages=[],players=[],player,gameInfo,onSendMessage,onDeleteMessage,onBack}) {
  const [text,setText]=useState("");
  const bottomRef=useRef(null);
  useEffect(()=>{bottomRef.current?.scrollIntoView({behavior:"smooth"});},[messages]);
  // Marca como visto sempre que há mensagens novas enquanto o chat está
  // aberto, para o ponto vermelho não voltar a acender ao sair.
  useEffect(()=>{ marcarChatVisto(gameInfo?.group_id, player.id); },[gameInfo?.group_id, player.id, messages.length]);
  return (
    <div className="screen" style={{height:"100vh",display:"flex",flexDirection:"column"}}>
      <div style={{background:"#141414",padding:"14px 16px",borderBottom:"1px solid #262626",flexShrink:0}}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <button className="field-nav-btn" onClick={onBack}><Icon name="left" size={14}/></button>
          <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white",letterSpacing:2}}>CHAT DO GRUPO</span>
        </div>
      </div>
      <div style={{flex:1,overflowY:"auto",padding:"12px 16px",background:"#0a0b08",display:"flex",flexDirection:"column",gap:8}}>
        {messages.length===0&&<p className="empty-msg">Sem mensagens ainda. Diz algo! 💬</p>}
        {messages.map(msg=>{
          const isMe=msg.player_id===player.id;
          const pl=players.find(p=>p.id===msg.player_id)||{name:msg.player_name,avatar_color:"#1ea851"};
          return (
            <div key={msg.id} style={{display:"flex",gap:8,flexDirection:isMe?"row-reverse":"row",alignItems:"flex-end"}}>
              {!isMe&&<Avatar player={pl} size={28}/>}
              <div style={{maxWidth:"75%"}}>
                {!isMe&&<div style={{fontSize:10,color:"#aab3a3",marginBottom:3,marginLeft:4}}>{msg.player_name}</div>}
                <div style={{background:isMe?"#1ea851":"#141414",color:"white",borderRadius:isMe?"14px 14px 4px 14px":"14px 14px 14px 4px",padding:"8px 12px",fontSize:13,fontWeight:500,border:isMe?"none":"1px solid #262626",wordBreak:"break-word",overflowWrap:"break-word"}}>{msg.message}</div>
                <div style={{display:"flex",gap:6,justifyContent:isMe?"flex-end":"flex-start",alignItems:"center",marginTop:2}}>
                  <span style={{fontSize:10,color:"#aab3a3"}}>{formatTime(new Date(msg.created_at).getTime())}</span>
                  {(isMe||player.is_admin)&&onDeleteMessage&&<button onClick={async()=>{ if(await askConfirm(isMe?"Apagar esta mensagem?":`Apagar a mensagem de ${msg.player_name}?`,{danger:true,confirmLabel:"Apagar"})) onDeleteMessage(msg.id); }} style={{background:"transparent",border:"none",color:"#98a290",fontSize:10,cursor:"pointer",padding:0}}>Apagar</button>}
                </div>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef}/>
      </div>
      <div style={{padding:"10px 16px",background:"#141414",borderTop:"1px solid #262626",display:"flex",gap:8,flexShrink:0}}>
        <input className="text-input" style={{flex:1}} placeholder="Escreve uma mensagem..." value={text} onChange={e=>setText(e.target.value)} onKeyDown={e=>e.key==="Enter"&&(onSendMessage(text),setText(""))}/>
        <button className="btn-add" disabled={!text.trim()} onClick={()=>{onSendMessage(text);setText("");}} style={{opacity:text.trim()?1:0.4,cursor:text.trim()?"pointer":"default"}}><Icon name="send" size={16}/></button>
      </div>
    </div>
  );
}

// ── NOVIDADES ────────────────────────────────────────────────────────────────
// Lista fixa no código, mais recente primeiro — sem tabela nova. Adiciona-se
// uma entrada aqui sempre que sai uma funcionalidade que valha a pena contar.
const NOVIDADES = [
  {id:"cartao-partilha",date:"01/10/2026", title:"Cartão para partilhar o resultado",   desc:"Em \"Histórico\", partilhar um jogo já não manda só texto — gera um cartão com o resultado, o MVP e as cores da tua equipa, pronto para o WhatsApp."},
  {id:"botoes-presenca",date:"30/09/2026", title:"Botões de presença mais simples",     desc:"\"Vou\" e \"Não vou\" ficam sempre com o mesmo texto, em vez de mudar consoante já tinhas respondido. Ao dizer que não vais, passa a perguntar se foi lesão."},
  {id:"equipas-cor",    date:"27/09/2026", title:"Nome e cor por equipa",               desc:"O admin já pode dar nome e cor própria a cada equipa em \"Gerir\" — fica assim em todo o lado, incluindo no histórico e no cartão de partilha."},
  {id:"lesionado",      date:"27/09/2026", title:"Marcar-te como lesionado",            desc:"Ao dizer que não vais a um jogo, já dá para indicar que foi lesão — fica registado junto do teu nome para o admin."},
  {id:"chat-moderar",   date:"27/09/2026", title:"Chat: apagar mensagens",              desc:"Já dá para apagar as tuas próprias mensagens. Quem é admin também pode apagar mensagens de qualquer pessoa no grupo."},
  {id:"menos-scroll",   date:"27/09/2026", title:"Menos scroll até à lista de presenças", desc:"A posição e as equipas automáticas escondem-se agora num cartão que abres quando precisares."},
  {id:"chat-nao-lida",  date:"26/09/2026", title:"Aviso de mensagem nova no chat",       desc:"Um ponto vermelho no botão do Chat mostra quando alguém escreveu algo que ainda não viste."},
];
function temNovidadeNaoLida(playerId) {
  if(!NOVIDADES.length || !playerId) return false;
  try { return localStorage.getItem(`novidades_vistas_${playerId}`) !== NOVIDADES[0].id; }
  catch(e){ return false; }
}
function marcarNovidadesVistas(playerId) {
  if(!playerId) return;
  try { localStorage.setItem(`novidades_vistas_${playerId}`, NOVIDADES[0].id); } catch(e){}
}

// ── O APITO FINAL ────────────────────────────────────────────────────────────
// Capa de jornal do último jogo fechado (ideia do Luís, dos tempos do OSM).
// Só para o grupo 37 por agora. Tudo vem do que já está na base de dados;
// as manchetes saem de listas fixas, sem IA.
const APITO_GRUPOS=[37];
// Ponto vermelho no botão do jornal: aparece quando sai uma edição nova
// (votação do MVP fechada) que este telemóvel ainda não abriu.
const apitoChave=gid=>`hhj_apito_visto_${gid}`;
function edicaoApitoNova(history=[],gid){
  if(!APITO_GRUPOS.includes(Number(gid))) return false;
  const ult=[...history].filter(h=>h.players_count>0&&h.mvp_finalized).sort((a,b)=>String(b.date).localeCompare(String(a.date)))[0];
  if(!ult) return false;
  try{ return localStorage.getItem(apitoChave(gid))!==String(ult.id); }catch{ return false; }
}
const escolher=(arr,seed)=>arr[Math.abs(seed)%arr.length];
function manchetesApito(d){
  const seed=[...(d.data||"")].reduce((a,c)=>a+c.charCodeAt(0),0);
  const v=d.vencedor;
  const titulo = v==="A"||v==="B"
    ? escolher([`EQUIPA ${v} VENCE E CONVENCE`,`NOITE DE GALA PARA A EQUIPA ${v}`,`A EQUIPA ${v} NÃO PERDOOU`,`EQUIPA ${v} SAI DE CABEÇA ERGUIDA`,`VITÓRIA COM SELO DA EQUIPA ${v}`],seed)
    : escolher(["NINGUÉM QUIS PERDER","EMPATE QUE SOUBE A POUCO","TUDO IGUAL NO PAVILHÃO"],seed);
  const mvpPerdeu = d.mvp && d.mvpEquipa && (v==="A"||v==="B") && d.mvpEquipa!==v;
  const sub = mvpPerdeu
    ? escolher([`MVP do lado dos vencidos: ninguém percebeu, todos votaram em ${d.mvp}`,`Perdeu o jogo, ganhou o prémio: ${d.mvp} é o MVP`,`Ironia da noite: ${d.mvp}, da equipa derrotada, leva o MVP`],seed+1)
    : d.mvp
    ? escolher([`${d.mvp} eleito o melhor em campo pelos colegas`,`${d.mvp} foi o homem do jogo`,`Os votos não deixam dúvidas: ${d.mvp} brilhou`],seed+1)
    : "A votação para o MVP ainda está aberta";
  return {titulo:d.manchete||titulo,sub};
}
// Contagem decrescente até o jornal sair (fecho da votação do MVP + 20 min).
function ContagemApito({alvo,pequeno=false}){
  const [agora,setAgora]=useState(Date.now());
  useEffect(()=>{ const t=setInterval(()=>setAgora(Date.now()),1000); return ()=>clearInterval(t); },[]);
  const falta=Math.max(0,new Date(alvo).getTime()-agora);
  const h=Math.floor(falta/3600e3), m=Math.floor(falta%3600e3/60e3), s=Math.floor(falta%60e3/1e3);
  const dd=n=>String(n).padStart(2,"0");
  const txt=falta===0?"A sair da tipografia…":`${h>0?h+"h ":""}${dd(m)}m ${dd(s)}s`;
  if(pequeno) return <div style={{fontSize:12,color:"#d4af37",marginBottom:6,fontVariantNumeric:"tabular-nums"}}>⏳ Sai para todos daqui a {txt}</div>;
  return <div style={{marginTop:14}}>
    <div style={{fontSize:11,letterSpacing:".15em",textTransform:"uppercase"}}>{falta===0?"":"Sai daqui a"}</div>
    <div style={{fontFamily:AP_BODY,fontWeight:700,fontSize:34,fontVariantNumeric:"tabular-nums",marginTop:2}}>{txt}</div>
  </div>;
}
function useApitoFinal(groupId){
  const [d,setD]=useState(null);
  const [versao,setVersao]=useState(0);
  useEffect(()=>{
    if(!groupId||!APITO_GRUPOS.includes(Number(groupId))) return;
    let vivo=true;
    (async()=>{
      const{data:h}=await supabase.from("game_history").select("id,date,winner_team,mvp_name,players_count,resultado,description,manchete,notas_cronica,mvp_finalized,closed_at,convidados,aviso_titulo,aviso_sub,foto_url").eq("group_id",groupId).gt("players_count",0).order("date",{ascending:false}).limit(1);
      const jogo=h?.[0]; if(!jogo) return;
      const{data:att}=await supabase.from("game_attendance").select("player_id,player_name,team,game_date,gr").eq("group_id",groupId).eq("game_date",jogo.date);
      const ids=[...new Set((att||[]).map(a=>a.player_id))];
      const{data:pls}=ids.length?await supabase.from("players").select("id,name,current_streak,created_at").in("id",ids):{data:[]};
      const{data:todas}=ids.length?await supabase.from("game_attendance").select("player_id").eq("group_id",groupId).in("player_id",ids):{data:[]};
      const nJogos={}; (todas||[]).forEach(a=>{nJogos[a.player_id]=(nJogos[a.player_id]||0)+1;});
      // Primeiro jogo registado: é estreia só se a conta é recente. Quem tem
      // conta há mais de 30 dias e só agora aparece está a voltar ao pavilhão.
      const recente=p=>!p.created_at||(new Date(jogo.date)-new Date(p.created_at))<30*864e5;
      const estreiasMembros=(pls||[]).filter(p=>nJogos[p.id]===1&&recente(p)).map(p=>p.name);
      // Convidados não têm presenças registadas: é estreia se o nome nunca
      // apareceu nos convidados de um jogo anterior do grupo.
      const{data:antesConv}=await supabase.from("game_history").select("convidados").eq("group_id",groupId).lt("date",jogo.date);
      const jaVieram=new Set((antesConv||[]).flatMap(x=>(x.convidados||[]).map(c=>String(c.nome||"").trim().toLowerCase())));
      const estreias=[...estreiasMembros,...(jogo.convidados||[]).map(c=>c.nome).filter(n=>n&&!jaVieram.has(String(n).trim().toLowerCase()))];
      const voltas=(pls||[]).filter(p=>nJogos[p.id]===1&&!recente(p)).map(p=>p.name);
      // Rei das vitórias da época (desde setembro) e quem regressou após faltar.
      let inicioEpoca=`${Number(jogo.date.slice(0,4))-(Number(jogo.date.slice(5,7))<8?1:0)}-08-01`;
      const{data:gEp}=await supabase.from("groups").select("epoca_inicio").eq("id",groupId).maybeSingle();
      if(gEp?.epoca_inicio&&gEp.epoca_inicio<jogo.date&&gEp.epoca_inicio>=inicioEpoca) inicioEpoca=gEp.epoca_inicio+"~";
      const{data:hist}=await supabase.from("game_history").select("date,winner_team,vitoria_todos").eq("group_id",groupId).gt("players_count",0).lte("date",jogo.date).order("date");
      const datas=(hist||[]).map(x=>x.date);
      const venc=Object.fromEntries((hist||[]).filter(x=>x.date>=inicioEpoca).map(x=>[x.date,x.winner_team]));
      const{data:epoca}=await supabase.from("game_attendance").select("player_name,team,game_date").eq("group_id",groupId).gte("game_date",inicioEpoca).lte("game_date",jogo.date);
      const todosV=new Set((hist||[]).filter(x=>x.vitoria_todos).map(x=>x.date)); const vit={}; (epoca||[]).forEach(a=>{ if(a.team&&a.team!=="SUB"&&(venc[a.game_date]===a.team||todosV.has(a.game_date))) vit[a.player_name]=(vit[a.player_name]||0)+1; });
      const maxV=Math.max(0,...Object.values(vit));
      const reis=Object.keys(vit).filter(n=>vit[n]===maxV);
      const{data:antes}=ids.length?await supabase.from("game_attendance").select("player_id,game_date").eq("group_id",groupId).in("player_id",ids).lt("game_date",jogo.date):{data:[]};
      const ult={}; (antes||[]).forEach(a=>{ if(!ult[a.player_id]||a.game_date>ult[a.player_id]) ult[a.player_id]=a.game_date; });
      const iJogo=datas.indexOf(jogo.date);
      const regressos=(pls||[]).filter(p=>ult[p.id]).map(p=>({nome:p.name,faltou:iJogo-datas.indexOf(ult[p.id])-1})).filter(x=>x.faltou>=2).sort((a,b)=>b.faltou-a.faltou);
      const{data:gi}=await supabase.from("game_info").select("date,time").eq("group_id",groupId).maybeSingle();
      if(!vivo) return;
      setD({foto:jogo.foto_url||null,aviso:jogo.aviso_titulo?{titulo:jogo.aviso_titulo,sub:jogo.aviso_sub||""}:null,pronto:!!jogo.mvp_finalized,sai:jogo.closed_at?new Date(new Date(jogo.closed_at).getTime()+12*3600e3+20*60e3):null,manchete:jogo.manchete||"",notas:jogo.notas_cronica||"",id:jogo.id,resultado:jogo.resultado||"",cronica:jogo.description||"",data:jogo.date,vencedor:jogo.winner_team,mvp:jogo.mvp_name,mvpEquipa:(att||[]).find(a=>a.player_name===jogo.mvp_name)?.team||null,jogadores:jogo.players_count,
        equipaA:[...(att||[]).filter(a=>a.team==="A").sort((x,y)=>(y.gr?1:0)-(x.gr?1:0)).map(a=>(a.gr?"🧤 ":"")+a.player_name),...(jogo.convidados||[]).filter(c=>c.equipa==="A").map(c=>c.nome)],equipaB:[...(att||[]).filter(a=>a.team==="B").sort((x,y)=>(y.gr?1:0)-(x.gr?1:0)).map(a=>(a.gr?"🧤 ":"")+a.player_name),...(jogo.convidados||[]).filter(c=>c.equipa==="B").map(c=>c.nome)],equipaC:[...(att||[]).filter(a=>a.team==="C").sort((x,y)=>(y.gr?1:0)-(x.gr?1:0)).map(a=>(a.gr?"🧤 ":"")+a.player_name),...(jogo.convidados||[]).filter(c=>c.equipa==="C").map(c=>c.nome)],
        estreias,voltas,reiVitorias:maxV>=2&&reis.length<=3?{nomes:reis,n:maxV}:null,regresso:regressos[0]||null,
        proximo:gi?.date?`${formatDisplayDate(gi.date)}${gi.time?`, ${gi.time}`:""}`:null});
    })().catch(()=>{});
    return ()=>{ vivo=false; };
  },[groupId,versao]);
  return [d,()=>setVersao(v=>v+1)];
}
const APITO_PAPEL="#ecdfc0", APITO_TINTA="#2a2118", APITO_VERMELHO="#7a1f14";
const AP_MAST="'UnifrakturMaguntia', 'Old English Text MT', serif", AP_HEAD="'Playfair Display', Georgia, serif", AP_BODY="'Old Standard TT', Georgia, serif";
const APITO_PERGUNTAS=[
  {k:"jogo",q:"Como foi o jogo?",op:["Equilibrado","Sem história","Reviravolta","Muito disputado","Jogo duro"]},
  {k:"destaque",q:"Quem esteve em destaque? E porquê?",ph:"Ex: Patarra carregou a equipa às costas"},
  {k:"golos",q:"Quem marcou mais golos?",ph:"Ex: Vítor, tranquilo à espera na frente"},
  {k:"gr",q:"E os guarda-redes?",ph:"Ex: os dois foram os melhores em campo"},
  {k:"perdeu",q:"E quem perdeu, o que se passou?",ph:"Ex: Miguel 5.ª semana seguida a perder"},
  {k:"historia",q:"Alguma história ou piada da noite?",ph:"Ex: já há quem queira mudar para a equipa do Vítor"},
  {k:"outros",q:"Regressos, estreias ou outra nota?",ph:"Ex: regresso do Barrinha com golos"},
];
const apitoNotas=(rs)=>APITO_PERGUNTAS.filter(p=>(rs[p.k]||"").trim()).map(p=>`${p.q} ${rs[p.k].trim()}`).join("\n");
const carregarFotoApito=url=>new Promise(res=>{ if(!url) return res(null); const i=new Image(); i.crossOrigin="anonymous"; i.onload=()=>res(i); i.onerror=()=>res(null); i.src=url; });
function desenharApito(d){
  const W=1080,c=document.createElement("canvas"); c.width=W;c.height=3800;
  const x=c.getContext("2d"); const {titulo,sub}=manchetesApito(d);
  // papel envelhecido: fundo, manchas e grão
  x.fillStyle=APITO_PAPEL; x.fillRect(0,0,W,3800);
  const g=x.createRadialGradient(W/2,900,200,W/2,900,1100); g.addColorStop(0,"rgba(255,250,235,.35)"); g.addColorStop(1,"rgba(120,85,40,.28)");
  x.fillStyle=g; x.fillRect(0,0,W,3800);
  for(let i=0;i<9000;i++){ x.fillStyle=`rgba(80,55,25,${Math.random()*0.06})`; x.fillRect(Math.random()*W,Math.random()*2800,1.5,1.5); }
  const T=APITO_TINTA; const linha=(y,w=2)=>{x.fillStyle=T;x.fillRect(60,y,W-120,w);};
  const dupla=y=>{linha(y,5);linha(y+10,1.5);};
  const quebrar=(t,max,font)=>{x.font=font;const ps=t.split(" ");const ls=[];let l="";ps.forEach(p=>{const n=l?l+" "+p:p;if(x.measureText(n).width>max&&l){ls.push(l);l=p;}else l=n;});if(l)ls.push(l);return ls;};
  x.textAlign="center"; x.fillStyle=T;
  x.font=`22px ${AP_BODY}`; x.fillText("FUNDADO NO PAVILHÃO  ·  EDIÇÃO SEMANAL  ·  PREÇO: UM PASSE CERTO",W/2,78);
  linha(96,1.5);
  x.font=`128px ${AP_MAST}`; x.fillText("O Apito Final",W/2,222);
  dupla(250);
  x.font=`italic 28px ${AP_BODY}`; x.fillText(`${formatDisplayDate(d.data)}  ·  ${d.jogadores} em campo`,W/2,298);
  linha(318,1.5);
  x.fillStyle=APITO_VERMELHO; let y=420;
  quebrar(titulo.toUpperCase(),W-130,`900 96px ${AP_HEAD}`).forEach(l=>{x.fillText(l,W/2,y);y+=100;});
  x.fillStyle=T;
  if(d.equipaC?.length){ x.font=`700 58px ${AP_BODY}`; x.fillText(d.vencedor?`Equipa ${d.vencedor} vence a noite`:"Noite de três equipas",W/2,y+20); y+=90; }
  else if(d.resultado){ x.font=`700 64px ${AP_BODY}`; x.fillText(`Equipa A  ${d.resultado.replace("-"," – ")}  Equipa B`,W/2,y+20); y+=90; }
  quebrar(sub,W-200,`italic 36px ${AP_BODY}`).forEach(l=>{x.fillText(l,W/2,y);y+=46;});
  y+=14; dupla(y); y+=60;
  // Foto do jogo (carregada antes, em d.fotoImg), em tons envelhecidos.
  if(d.fotoImg){ const fw=W-160, fh=Math.round(fw*d.fotoImg.naturalHeight/d.fotoImg.naturalWidth); y-=20;
    x.save(); x.filter="sepia(0.6) contrast(1.05) saturate(0.75) brightness(0.97)"; x.drawImage(d.fotoImg,80,y,fw,fh); x.restore();
    x.strokeStyle=APITO_TINTA; x.lineWidth=2; x.strokeRect(80,y,fw,fh); y+=fh+40;
    x.textAlign="center"; x.font=`italic 27px ${AP_BODY}`; x.fillText(`As equipas no final do jogo de ${formatDisplayDate(d.data).replace(/^[^,]*, /,"")}`,W/2,y); y+=60; }
  if(d.cronica){
    x.textAlign="left"; const ls=quebrar(d.cronica,W-160,`31px ${AP_BODY}`);
    // capitular
    x.font=`900 92px ${AP_HEAD}`; const cap=ls[0][0]; x.fillText(cap,80,y+44); const cw=x.measureText(cap).width+12;
    x.font=`31px ${AP_BODY}`;
    const resto=quebrar(d.cronica.slice(1),W-160-cw,`31px ${AP_BODY}`);
    resto.slice(0,2).forEach((l,i)=>x.fillText(l,80+cw,y+i*42));
    quebrar(resto.slice(2).join(" "),W-160,`31px ${AP_BODY}`).forEach((l,i)=>x.fillText(l,80,y+(i+2)*42));
    y+=Math.max(2,resto.length)*42+24; x.textAlign="center"; linha(y-10,1.5); y+=50;
  }
  x.textAlign="left";
  const col=(tx,nomes,cx)=>{x.font=`900 40px ${AP_HEAD}`;x.fillText(tx,cx,y);x.font=`30px ${AP_BODY}`;nomes.slice(0,8).forEach((n,i)=>x.fillText(n,cx,y+48+i*38));};
  if(d.equipaC?.length){
    // Três equipas: três colunas mais estreitas.
    const cw=(W-160)/3, hh=44+Math.max(d.equipaA.length,d.equipaB.length,d.equipaC.length,1)*36;
    const col3=(tx,nomes,cx)=>{x.font=`900 36px ${AP_HEAD}`;x.fillText(tx,cx,y);x.font=`26px ${AP_BODY}`;nomes.slice(0,8).forEach((n,i)=>x.fillText(n,cx,y+44+i*36,cw-20));};
    col3(`Equipa A${d.vencedor==="A"?" ★":""}`,d.equipaA,80); col3(`Equipa B${d.vencedor==="B"?" ★":""}`,d.equipaB,80+cw+12); col3(`Equipa C${d.vencedor==="C"?" ★":""}`,d.equipaC,80+2*cw+12);
    x.fillRect(80+cw-6,y-30,1.5,hh); x.fillRect(80+2*cw-6,y-30,1.5,hh);
    y+=hh+20; linha(y,1.5); y+=52;
  } else {
  col(`Equipa A${d.vencedor==="A"?" ★":""}`,d.equipaA,80); col(`Equipa B${d.vencedor==="B"?" ★":""}`,d.equipaB,W/2+20);
  x.fillRect(W/2,y-30,1.5,48+Math.max(d.equipaA.length,d.equipaB.length,1)*38);
  y+=48+Math.max(d.equipaA.length,d.equipaB.length,1)*38+20; linha(y,1.5); y+=52;
  }
  x.textAlign="center";
  const notas=[]; if(d.reiVitorias) notas.push(`🏆 Rei das vitórias: ${d.reiVitorias.nomes.join(", ")}, com ${d.reiVitorias.n} esta época`); (d.voltas||[]).forEach(n=>notas.push(`🔙 ${n} regressa ao pavilhão`)); if(d.regresso) notas.push(`🔙 ${d.regresso.nome} regressa ao pavilhão após ${d.regresso.faltou} jogos de ausência`); if(d.estreias.length) notas.push(`Estreia: ${d.estreias.join(", ")}`);
  notas.forEach(n=>{quebrar(n,W-160,`italic 31px ${AP_BODY}`).forEach(l=>{x.fillText(l,W/2,y);y+=42;});y+=6;});
  if(d.aviso){y+=14;const bx=60,bw=W-120,bh=230;x.save();x.strokeStyle=APITO_TINTA;x.lineWidth=5;x.strokeRect(bx,y,bw,bh);x.lineWidth=1.5;x.strokeRect(bx+10,y+10,bw-20,bh-20);x.fillStyle=APITO_TINTA;x.font=`700 26px ${AP_BODY}`;x.fillText("· AVISO À EQUIPA ·",W/2,y+58);x.fillStyle=APITO_VERMELHO;x.font=`900 64px ${AP_HEAD}`;x.fillText(d.aviso.titulo.toUpperCase(),W/2,y+132,bw-60);x.fillStyle=APITO_TINTA;x.font=`italic 34px ${AP_BODY}`;x.fillText(d.aviso.sub,W/2,y+188,bw-60);x.restore();y+=bh+30;}
  const fim=Math.max(y+20,1230);
  dupla(fim); x.font=`700 34px ${AP_BODY}`;
  x.fillText(d.proximo?`Próximo jogo: ${d.proximo}  ·  hojehajogo.pt`:"hojehajogo.pt",W/2,fim+66);
  const out=document.createElement("canvas"); out.width=W; out.height=fim+110;
  out.getContext("2d").drawImage(c,0,0);
  return out;
}
// Edição especial do fecho da época: fica no Jornal da semana até haver o
// primeiro jogo da época nova (depois continua em Estatísticas → Épocas).
function JornalEpoca({groupId,onVisivel}){
  const [j,setJ]=useState(null); const [aPartilhar,setAPartilhar]=useState(false);
  useEffect(()=>{ if(!groupId) return; (async()=>{
    const{data:jj}=await supabase.from("epoca_jornais").select("season,image_url").eq("group_id",groupId).order("created_at",{ascending:false}).limit(1);
    if(!jj?.[0]) return;
    const{data:novos}=await supabase.from("game_history").select("id").eq("group_id",groupId).is("season",null).gt("players_count",0).limit(1);
    if(novos?.length) return;
    setJ(jj[0]); onVisivel?.(true);
  })(); },[groupId]);
  if(!j) return null;
  const partilhar=async()=>{
    setAPartilhar(true);
    try{
      const blob=await (await fetch(j.image_url)).blob(); const f=new File([blob],`apito-final-epoca-${j.season}.jpg`,{type:"image/jpeg"});
      if(navigator.canShare?.({files:[f]})) await navigator.share({files:[f],text:`📰 O Apito Final — Balanço da época ${j.season}`}).catch(()=>{});
      else{ const a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download=f.name; a.click(); }
    } finally { setAPartilhar(false); }
  };
  return (
    <div style={{marginBottom:18}}>
      <img src={j.image_url} alt={`O Apito Final — Balanço da época ${j.season}`} style={{width:"100%",display:"block",borderRadius:4,boxShadow:"0 6px 20px rgba(0,0,0,.5)"}}/>
      <button onClick={partilhar} disabled={aPartilhar} style={{width:"100%",marginTop:8,padding:10,border:"none",borderRadius:10,background:"#ecdfc0",color:"#2a2118",fontWeight:800,fontSize:14,cursor:"pointer"}}>{aPartilhar?"A preparar...":"📰 Partilhar o jornal da época"}</button>
    </div>
  );
}

function ApitoFinal({groupId,isAdmin=false}){
  const [d,recarregar]=useApitoFinal(groupId);
  const [aGerar,setAGerar]=useState(false);
  const [editar,setEditar]=useState(false);
  const [res,setRes]=useState(""); const [notas,setNotas]=useState(""); const [avT,setAvT]=useState(""); const [pts,setPts]=useState(""); const [rs,setRs]=useState({}); const [prev,setPrev]=useState(null); const [aFoto,setAFoto]=useState(false); const [man,setMan]=useState(""); const [aRedigir,setARedigir]=useState(false); const [avS,setAvS]=useState("");
  const [aEscrever,setAEscrever]=useState(false); const [erro,setErro]=useState("");
  useEffect(()=>{ if(d?.pronto&&d?.id){ try{ localStorage.setItem(apitoChave(groupId),String(d.id)); }catch{} } },[d?.pronto,d?.id,groupId]);
  if(!d) return null;
  // Só sai depois de fechar a votação do MVP (12h depois de fechar o jogo).
  // O admin vê-o antes, para preparar a crónica.
  if(!d.pronto&&!isAdmin) return (
    <div style={{background:APITO_PAPEL,color:APITO_TINTA,padding:"22px 16px",textAlign:"center",fontFamily:AP_BODY,marginBottom:14}}>
      <div style={{fontFamily:AP_MAST,fontSize:36}}>O Apito Final</div>
      <div style={{fontStyle:"italic",fontSize:14,marginTop:8}}>A edição desta semana está na tipografia.<br/>Sai {d.sai?`às ${d.sai.toLocaleTimeString("pt-PT",{hour:"2-digit",minute:"2-digit"})} de ${d.sai.toLocaleDateString("pt-PT",{weekday:"long"})}`:"em breve"}, quando fechar a votação do MVP.</div>
      {d.sai&&<ContagemApito alvo={d.sai}/>}
    </div>
  );
  const {titulo,sub}=manchetesApito(d);
  const escrever=async()=>{
    if(!notas.trim()){ setErro("Escreve a crónica do jogo."); return; }
    setAEscrever(true); setErro("");
    // Sem IA por agora: o texto escrito vai para a capa tal como está.
    const{error}=await supabase.from("game_history").update({description:notas.trim(),resultado:res.trim()||null,manchete:man.trim()||null,notas_cronica:pts.trim()||null,aviso_titulo:avT.trim()||null,aviso_sub:avS.trim()||null}).eq("id",d.id);
    setAEscrever(false);
    if(error){ setErro("Não foi possível guardar. Tenta outra vez."); return; }
    setEditar(false); recarregar();
  };
  const redigir=async()=>{
    const notasIA=[apitoNotas(rs),pts.trim()].filter(Boolean).join("\n");
    if(!notasIA){ setErro("Responde a pelo menos uma pergunta."); return; }
    setARedigir(true); setErro("");
    try{
      const{data,error}=await supabase.functions.invoke("apito-cronica",{body:{history_id:d.id,notas:notasIA,resultado:res.trim()}});
      if(error||!data?.cronica){ let m=data?.error; try{ m=m||(await error?.context?.json?.())?.error; }catch{} setErro(m||"Não foi possível redigir. Tenta outra vez."); return; }
      setMan(data.manchete||""); setNotas(data.cronica); setPts(notasIA); setRs({});
    } finally { setARedigir(false); }
  };
  const preVer=async()=>{
    await Promise.all(["128px 'UnifrakturMaguntia'","900 96px 'Playfair Display'","31px 'Old Standard TT'","italic 31px 'Old Standard TT'","700 31px 'Old Standard TT'"].map(f=>document.fonts?.load?.(f).catch(()=>{})));
    const dv={...d,manchete:man.trim()||null,cronica:notas.trim(),resultado:res.trim(),aviso:avT.trim()?{titulo:avT.trim(),sub:avS.trim()}:null};
    dv.fotoImg=await carregarFotoApito(dv.foto);
    setPrev(desenharApito(dv).toDataURL("image/png"));
  };
  const partilhar=async()=>{
    setAGerar(true);
    try{
      await Promise.all(["128px 'UnifrakturMaguntia'","900 96px 'Playfair Display'","31px 'Old Standard TT'","italic 31px 'Old Standard TT'","700 31px 'Old Standard TT'"].map(f=>document.fonts?.load?.(f).catch(()=>{})));
      const fotoImg=await carregarFotoApito(d.foto);
      const blob=await new Promise(r=>desenharApito({...d,fotoImg}).toBlob(r,"image/png"));
      const f=new File([blob],`apito-final-${d.data}.png`,{type:"image/png"});
      if(navigator.canShare?.({files:[f]})) await navigator.share({files:[f],text:`📰 O Apito Final — ${titulo}`}).catch(()=>{});
      else{ const a=document.createElement("a"); a.href=URL.createObjectURL(blob); a.download=f.name; a.click(); }
    } finally { setAGerar(false); }
  };
  const T=APITO_TINTA, regra=`1px solid ${T}`, dupla={borderTop:`3px solid ${T}`,borderBottom:regra,height:3};
  const btn={width:"100%",padding:"10px",borderRadius:2,fontFamily:AP_BODY,fontWeight:700,fontSize:14,cursor:"pointer"};
  return (
    <>{!d.pronto&&<div style={{fontSize:12,color:"#d4af37",marginBottom:6}}>👀 Só tu vês esta pré-visualização. O jornal sai para todos quando fechar a votação do MVP.</div>}
      {!d.pronto&&d.sai&&<ContagemApito alvo={d.sai} pequeno/>}
    <div style={{background:`radial-gradient(ellipse at 50% 35%, #f6edd4 0%, ${APITO_PAPEL} 55%, #d9c79c 100%)`,color:T,padding:"12px 14px 14px",marginBottom:14,boxShadow:"0 6px 20px rgba(0,0,0,.5)",fontFamily:AP_BODY}}>
      <div style={{fontSize:9,textAlign:"center",letterSpacing:1.5,borderBottom:regra,paddingBottom:4}}>FUNDADO NO PAVILHÃO · EDIÇÃO SEMANAL</div>
      <div style={{fontFamily:AP_MAST,fontSize:46,lineHeight:1.15,textAlign:"center",margin:"4px 0"}}>O Apito Final</div>
      <div style={dupla}/>
      <div style={{textAlign:"center",fontStyle:"italic",fontSize:12,padding:"5px 0",borderBottom:regra}}>{formatDisplayDate(d.data)} · {d.jogadores} em campo</div>
      <div style={{fontFamily:AP_HEAD,fontWeight:900,fontSize:30,lineHeight:1.02,textAlign:"center",color:APITO_VERMELHO,textTransform:"uppercase",margin:"12px 0 6px",textWrap:"balance"}}>{titulo}</div>
      {d.equipaC?.length?<div style={{fontWeight:700,fontSize:22,textAlign:"center"}}>{d.vencedor?`Equipa ${d.vencedor} vence a noite`:"Noite de três equipas"}</div>
        :d.resultado&&<div style={{fontWeight:700,fontSize:22,textAlign:"center"}}>Equipa A {d.resultado.replace("-"," – ")} Equipa B</div>}
      <div style={{fontStyle:"italic",fontSize:15,textAlign:"center",margin:"6px 0 10px"}}>{sub}</div>
      <div style={dupla}/>
      {d.foto&&<figure style={{margin:"10px 0 4px"}}><img src={d.foto} alt="As equipas no final do jogo" style={{width:"100%",display:"block",border:`1px solid ${T}`,filter:"sepia(0.6) contrast(1.05) saturate(0.75)"}}/><figcaption style={{fontStyle:"italic",fontSize:12,textAlign:"center",marginTop:4}}>As equipas no final do jogo</figcaption></figure>}
      {d.cronica&&<p style={{fontSize:14.5,lineHeight:1.55,margin:"10px 0",textAlign:"justify",hyphens:"auto"}}>
        <span style={{float:"left",fontFamily:AP_HEAD,fontWeight:900,fontSize:46,lineHeight:.85,margin:"4px 6px 0 0"}}>{d.cronica[0]}</span>{d.cronica.slice(1)}</p>}
      <div style={{display:"grid",gridTemplateColumns:d.equipaC?.length?"1fr 1fr 1fr":"1fr 1fr",borderTop:regra,paddingTop:8,clear:"both"}}>
        {[["A",d.equipaA],["B",d.equipaB],...(d.equipaC?.length?[["C",d.equipaC]]:[])].map(([t,ns],i)=>(
          <div key={t} style={{padding:i?"0 0 0 10px":"0 10px 0 0",borderLeft:i?regra:"none"}}><div style={{fontFamily:AP_HEAD,fontWeight:900,fontSize:16}}>Equipa {t}{d.vencedor===t?" ★":""}</div>
            <div style={{fontSize:13,lineHeight:1.45}}>{ns.join(", ")||"—"}</div></div>
        ))}
      </div>
      {(d.reiVitorias||d.regresso||d.estreias.length>0||d.voltas?.length>0)&&<div style={{borderTop:regra,marginTop:8,paddingTop:6,fontSize:13,lineHeight:1.5,fontStyle:"italic",textAlign:"center"}}>
        {d.reiVitorias&&<div>🏆 Rei das vitórias: <b>{d.reiVitorias.nomes.join(", ")}</b>, com {d.reiVitorias.n} esta época</div>}
        {(d.voltas||[]).map(n=><div key={n}>🔙 <b>{n}</b> regressa ao pavilhão</div>)}
        {d.regresso&&<div>🔙 <b>{d.regresso.nome}</b> regressa ao pavilhão após {d.regresso.faltou} jogos de ausência</div>}
        {d.estreias.length>0&&<div>Estreia: <b>{d.estreias.join(", ")}</b></div>}
      </div>}
      {d.aviso&&<div style={{border:`3px double ${T}`,margin:"10px 0 2px",padding:"8px 6px",textAlign:"center"}}><div style={{fontSize:10,fontWeight:700,letterSpacing:1.5}}>· AVISO À EQUIPA ·</div><div style={{fontFamily:AP_HEAD,fontWeight:900,fontSize:22,color:APITO_VERMELHO,textTransform:"uppercase",lineHeight:1.1,margin:"4px 0"}}>{d.aviso.titulo}</div><div style={{fontStyle:"italic",fontSize:13}}>{d.aviso.sub}</div></div>}
      {d.proximo&&<><div style={{...dupla,marginTop:8}}/><div style={{paddingTop:5,textAlign:"center",fontWeight:700,fontSize:13}}>Próximo jogo: {d.proximo}</div></>}
      <button onClick={partilhar} disabled={aGerar} style={{...btn,marginTop:12,border:"none",background:T,color:APITO_PAPEL}}>{aGerar?"A preparar...":"📰 Partilhar a capa"}</button>
      {isAdmin&&!editar&&<button onClick={()=>{setRes(d.resultado);setNotas(d.cronica||"");setPts(d.notas||"");setMan(d.manchete||"");setAvT(d.aviso?.titulo||"");setAvS(d.aviso?.sub||"");setErro("");setEditar(true);}} style={{...btn,marginTop:8,border:`1px solid ${T}`,background:"transparent",color:T}}>✍️ Escrever a crónica</button>}
      {isAdmin&&editar&&<div style={{marginTop:10,display:"grid",gap:8}}>
        <input value={res} onChange={e=>setRes(e.target.value)} placeholder="Resultado (ex: 6-0)" style={{padding:9,border:`1px solid ${T}`,background:"#fbf6e8",color:T,fontSize:14,fontFamily:AP_BODY}}/>
        {APITO_PERGUNTAS.map(p=><div key={p.k}><div style={{fontWeight:700,fontSize:13.5,marginBottom:4}}>{p.q}</div>
          {p.op?<div style={{display:"flex",flexWrap:"wrap",gap:6}}>{p.op.map(o=><button key={o} type="button" onClick={()=>setRs(v=>({...v,[p.k]:v[p.k]===o?"":o}))} style={{padding:"6px 10px",border:`1px solid ${T}`,borderRadius:2,fontFamily:AP_BODY,fontSize:13,cursor:"pointer",background:rs[p.k]===o?T:"transparent",color:rs[p.k]===o?APITO_PAPEL:T}}>{o}</button>)}</div>
          :<input value={rs[p.k]||""} onChange={e=>setRs(v=>({...v,[p.k]:e.target.value}))} placeholder={p.ph} style={{width:"100%",boxSizing:"border-box",padding:9,border:`1px solid ${T}`,background:"#fbf6e8",color:T,fontSize:14,fontFamily:AP_BODY}}/>}</div>)}
        <button onClick={redigir} disabled={aRedigir} style={{...btn,border:`1px solid ${T}`,background:"transparent",color:T}}>{aRedigir?"A redigir...":"✨ Redigir manchete e crónica"}</button>
        <input value={man} onChange={e=>setMan(e.target.value)} placeholder="Manchete (vazio = automática)" style={{padding:9,border:`1px solid ${T}`,background:"#fbf6e8",color:T,fontSize:14,fontFamily:AP_BODY,fontWeight:700}}/>
        <textarea value={notas} onChange={e=>setNotas(e.target.value)} rows={7} placeholder="A crónica do jogo..." style={{padding:9,border:`1px solid ${T}`,background:"#fbf6e8",color:T,fontSize:14,fontFamily:AP_BODY}}/>
        <label style={{...btn,display:"block",textAlign:"center",border:`1px solid ${T}`,background:"transparent",color:T}}>
          {aFoto?"A carregar a foto...":d.foto?"📷 Trocar a foto do jogo":"📷 Foto do jogo (opcional)"}
          <input type="file" accept="image/*" style={{display:"none"}} disabled={aFoto} onChange={async e=>{
            const f=e.target.files?.[0]; e.target.value=""; if(!f) return;
            setAFoto(true); setErro("");
            try{
              // Reduz para 1600px de largura antes de enviar: as fotos do telemóvel são enormes.
              const img=await new Promise((ok,ko)=>{const i=new Image();i.onload=()=>ok(i);i.onerror=ko;i.src=URL.createObjectURL(f);});
              const k=Math.min(1,1600/img.naturalWidth), cv=document.createElement("canvas"); cv.width=Math.round(img.naturalWidth*k); cv.height=Math.round(img.naturalHeight*k);
              cv.getContext("2d").drawImage(img,0,0,cv.width,cv.height);
              const blob=await new Promise(r=>cv.toBlob(r,"image/jpeg",0.85));
              const caminho=`${groupId}/${d.data}-${Date.now()}.jpg`;
              const{error:eUp}=await supabase.storage.from("apito").upload(caminho,blob,{contentType:"image/jpeg"});
              if(eUp) throw eUp;
              const url=supabase.storage.from("apito").getPublicUrl(caminho).data.publicUrl;
              const{error:eG}=await supabase.from("game_history").update({foto_url:url}).eq("id",d.id);
              if(eG) throw eG;
              recarregar();
            }catch(_){ setErro("Não foi possível carregar a foto. Tenta outra vez."); }
            finally{ setAFoto(false); }
          }}/>
        </label>
        {d.foto&&<button onClick={async()=>{ await supabase.from("game_history").update({foto_url:null}).eq("id",d.id); recarregar(); }} style={{background:"none",border:"none",color:T,fontSize:12,textDecoration:"underline",cursor:"pointer"}}>Tirar a foto</button>}
        <input value={avT} onChange={e=>setAvT(e.target.value)} placeholder="Aviso em destaque (opcional, ex: Jantar final de época)" style={{padding:9,border:`1px solid ${T}`,background:"#fbf6e8",color:T,fontSize:14,fontFamily:AP_BODY}}/>
        {avT.trim()&&<input value={avS} onChange={e=>setAvS(e.target.value)} placeholder="Quando e onde (ex: Sexta, 20h)" style={{padding:9,border:`1px solid ${T}`,background:"#fbf6e8",color:T,fontSize:14,fontFamily:AP_BODY}}/>}
        {erro&&<div style={{color:APITO_VERMELHO,fontSize:13}}>{erro}</div>}
        <div style={{display:"flex",gap:8}}><button onClick={preVer} style={{...btn,flex:1,border:`1px solid ${T}`,background:"transparent",color:T}}>👁️ Pré-visualizar</button></div>
        <div style={{display:"flex",gap:8}}><button onClick={()=>setEditar(false)} style={{...btn,flex:1,border:`1px solid ${T}`,background:"transparent",color:T}}>Cancelar</button>
        <button onClick={escrever} disabled={aEscrever} style={{...btn,flex:1,border:"none",background:T,color:APITO_PAPEL}}>{aEscrever?"A guardar...":"Guardar"}</button></div>
      </div>}
    </div>
    {prev&&<div onClick={()=>setPrev(null)} style={{position:"fixed",inset:0,background:"rgba(0,0,0,.85)",zIndex:1000,overflowY:"auto",padding:"16px 12px"}}>
      <div style={{color:"#fff",fontSize:13,textAlign:"center",marginBottom:8}}>Pré-visualização · toca para fechar</div>
      <img src={prev} alt="Pré-visualização da capa" style={{width:"100%",maxWidth:480,display:"block",margin:"0 auto"}}/>
    </div>}</>
  );
}

function NovidadesView({player, onBack, groupId}) {
  const [epocaVisivel,setEpocaVisivel]=useState(false); const [verCronica,setVerCronica]=useState(false);
  useEffect(()=>{ marcarNovidadesVistas(player.id); },[player.id]);
  return (
    <div className="screen">
      <div style={{background:"#141414",padding:"16px 16px 20px",borderBottom:"1px solid #262626"}}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <button className="field-nav-btn" onClick={onBack}><Icon name="left" size={14}/></button>
          <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white",letterSpacing:2}}>{APITO_GRUPOS.includes(Number(groupId))?"JORNAL DA SEMANA":"NOVIDADES"}</span>
        </div>
      </div>
      <div style={{padding:16}}>
        {APITO_GRUPOS.includes(Number(groupId))&&<JornalEpoca groupId={groupId} onVisivel={setEpocaVisivel}/>}
                {!epocaVisivel&&<ApitoFinal groupId={groupId} isAdmin={!!player.is_admin}/>}
        {!APITO_GRUPOS.includes(Number(groupId))&&NOVIDADES.map(n=>(
          <div key={n.id} style={{background:"#141414",border:"1px solid #262626",borderRadius:14,padding:"14px 16px",marginBottom:10}}>
            <div style={{fontSize:10,color:"#aab3a3",marginBottom:4,fontWeight:700,letterSpacing:0.5}}>{n.date}</div>
            <div style={{fontSize:15,fontWeight:800,color:"white",marginBottom:4}}>{n.title}</div>
            <div style={{fontSize:13,color:"#aab3a3",lineHeight:1.5}}>{n.desc}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── PROFILE VIEW ─────────────────────────────────────────────────────────────
function ProfileView({player,onUpdateProfile,onBack,onLogout,onSwitchAccount,onMudarGrupo,onEntrarCodigo,activeGroupId=null,showToast=()=>{}}) {
  const [newName,setNewName]=useState(player.name);
  const [newPhone,setNewPhone]=useState(player.phone||"");
  const [newPw,setNewPw]=useState("");
  const [newPwC,setNewPwC]=useState("");
  const [showPw,setShowPw]=useState(false);
  const [color,setColor]=useState(player.avatar_color||AVATAR_COLORS[0]);
  const [editOpen,setEditOpen]=useState(false);
  const [bugOpen,setBugOpen]=useState(false);
  const [bugMsg,setBugMsg]=useState("");
  const [bugTipo,setBugTipo]=useState("problema"); // "problema" | "sugestao" — sem coluna nova na BD, vai como prefixo na mensagem
  const [bugSent,setBugSent]=useState(false);
  const [bugSending,setBugSending]=useState(false);
  const [avatarSaving,setAvatarSaving]=useState(false);

  const submitBug=async()=>{
    if(!bugMsg.trim()||bugSending) return;
    setBugSending(true);
    const prefixo=bugTipo==="sugestao"?"[SUGESTÃO] ":"[PROBLEMA] ";
    const {error}=await supabase.from("bug_reports").insert({
      group_id:activeGroupId||player.group_id,
      player_id:player.id,
      player_name:player.name,
      message:prefixo+bugMsg.trim(),
    });
    setBugSending(false);
    if(error){ showToast("Não foi possível enviar. Tenta outra vez.","err"); return; }
    setBugSent(true);
    setBugMsg("");
    setTimeout(()=>{ setBugOpen(false); setBugSent(false); },1800);
  };

  return (
    <div className="screen">
      <div style={{background:"#141414",padding:"14px 16px",borderBottom:"1px solid #262626"}}>
        <div style={{display:"flex",alignItems:"center",gap:10}}>
          <button className="field-nav-btn" onClick={onBack} aria-label="Voltar"><Icon name="left" size={14}/></button>
          <span style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"white",letterSpacing:2}}>PERFIL</span>
        </div>
      </div>
      <div className="body">
        {/* Avatar + nome + stats rápidas */}
        <div style={{textAlign:"center",padding:"24px 0 20px",borderBottom:"1px solid #262626",marginBottom:16}}>
          <div style={{position:"relative",display:"inline-block",marginBottom:12}}>
            <Avatar player={{...player,avatar_color:color}} size={88}/>
            <label aria-label="Mudar foto de perfil" style={{position:"absolute",bottom:2,right:2,width:26,height:26,background:"#141414",borderRadius:"50%",display:"flex",alignItems:"center",justifyContent:"center",cursor:avatarSaving?"wait":"pointer",fontSize:13,border:"2px solid #0a0b08",opacity:avatarSaving?0.6:1}}>
              {avatarSaving?"⏳":"📷"}
              <input type="file" accept="image/*" disabled={avatarSaving} style={{display:"none"}} onChange={async(e)=>{
                const file=e.target.files[0];
                if(!file) return;
                setAvatarSaving(true);
                const dataUrl=await resizeImageToDataUrl(file);
                const{error}=await supabase.from("players").update({avatar_url:dataUrl}).eq("id",player.id);
                if(error){ setAvatarSaving(false); showToast("Não foi possível mudar a foto. Tenta outra vez.","err"); return; }
                window.location.reload();
              }}/>
            </label>
          </div>
          <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:"white",letterSpacing:1,marginBottom:2}}>{player.name}</div>
          <div style={{fontSize:11,color:"#aab3a3",marginBottom:16}}>{player.is_admin?"⚡ Admin":`${["GR","Guarda-Redes"].includes(player.position)?"🧤":"⚽"} ${player.position||"Polivalente"}`}</div>
          {/* Stats rápidas */}
          <div style={{display:"flex",justifyContent:"center",gap:24}}>
            <div style={{textAlign:"center"}}>
              <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"#ffffff",lineHeight:1}}>{player.total_games||0}</div>
              <div style={{fontSize:10.5,color:"#aab3a3",fontWeight:700,letterSpacing:1}}>JOGOS</div>
            </div>
            <div style={{width:1,background:"#262626"}}/>
            <div style={{textAlign:"center"}}>
              <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"#ffffff",lineHeight:1}}>{player.current_streak||0}</div>
              <div style={{fontSize:10.5,color:"#aab3a3",fontWeight:700,letterSpacing:1}}>SÉRIE</div>
            </div>
            <div style={{width:1,background:"#262626"}}/>
            <div style={{textAlign:"center"}}>
              <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"#ffffff",lineHeight:1}}>{player.best_streak||0}</div>
              <div style={{fontSize:10.5,color:"#aab3a3",fontWeight:700,letterSpacing:1}}>RECORDE</div>
            </div>
          </div>
        </div>

        {/* Cor do avatar */}
        <div style={{fontSize:10.5,fontWeight:700,color:"#98a290",letterSpacing:2,marginBottom:8}}>CONTA</div>
        <div style={{marginBottom:12}}>
          <div style={{fontSize:10.5,fontWeight:700,color:"#aab3a3",letterSpacing:1,marginBottom:8}}>Cor do avatar</div>
          <div style={{display:"flex",gap:7,flexWrap:"wrap"}}>
            {AVATAR_COLORS.map((c,i)=><button key={c} aria-label={`Cor de avatar ${i+1}`} onClick={()=>{setColor(c);onUpdateProfile(null,null,c,undefined);}} style={{width:38,height:38,borderRadius:"50%",background:c,border:color===c?"3px solid white":"2px solid transparent",cursor:"pointer",flexShrink:0}}/>)}
          </div>
        </div>

        {/* Editar perfil expansível */}
        <div style={{marginBottom:12}}>
          <button onClick={()=>setEditOpen(v=>!v)} style={{width:"100%",background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"12px 14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
            <span style={{fontSize:13,fontWeight:700,color:"white"}}>✏️ Editar perfil</span>
            <span style={{fontSize:12,color:"#98a290"}}>{editOpen?"▲":"▼"}</span>
          </button>
          {editOpen&&<div style={{background:"#141414",border:"1px solid #262626",borderTop:"none",borderRadius:"0 0 12px 12px",padding:"14px",display:"flex",flexDirection:"column",gap:10}}>
            <label className="field-label">Nome</label>
            <input className="text-input" value={newName} onChange={e=>setNewName(e.target.value)}/>
            {player.is_admin&&<>
              <label className="field-label">Username</label>
              <input className="text-input" value={player.username||player.phone||""} readOnly style={{cursor:"not-allowed"}}/>
            </>}
            {!player.is_admin&&<>
              <label className="field-label">Telemóvel</label>
              <input className="text-input" type="tel" value={newPhone} onChange={e=>setNewPhone(e.target.value.replace(/[^0-9\s+]/g,""))} placeholder="9XX XXX XXX"/>
            </>}
            <label className="field-label">Nova password</label>
            <div style={{display:"flex",gap:8}}>
              <input className="text-input" type={showPw?"text":"password"} value={newPw} onChange={e=>setNewPw(e.target.value)} placeholder="Nova password..."/>
              <button className="icon-ghost" onClick={()=>setShowPw(v=>!v)} aria-label={showPw?"Esconder password":"Mostrar password"}><Icon name={showPw?"eyeoff":"eye"} size={15}/></button>
            </div>
            <label className="field-label">Confirmar password</label>
            <input className="text-input" type={showPw?"text":"password"} value={newPwC} onChange={e=>setNewPwC(e.target.value)} placeholder="Repetir password..."/>
            <button className="btn-primary" style={{justifyContent:"center"}} onClick={()=>{
              if(newPw&&limparPassword(newPw)!==limparPassword(newPwC)){showToast("As passwords não coincidem","err");return;}
              onUpdateProfile(newName,newPw,color,newPhone);
              if(newPw) setTimeout(()=>onLogout(),800);
              else setEditOpen(false);
            }}><Icon name="check" size={15}/> {newPw?"GUARDAR E SAIR":"GUARDAR"}</button>
            {newPw&&<p style={{fontSize:11,color:"#aab3a3",textAlign:"center"}}>💡 Após guardar volta a entrar com os novos dados.</p>}
          </div>}
        </div>

        {/* Código do grupo */}
        <div style={{fontSize:10.5,fontWeight:700,color:"#98a290",letterSpacing:2,marginTop:16,marginBottom:8}}>GRUPO</div>
        <GroupCodeCard groupId={activeGroupId||player.group_id} isAdmin={!!player.is_admin} showToast={showToast}/>

        {/* Ações */}
        <div style={{display:"flex",flexDirection:"column",gap:8,marginTop:8}}>
          <button onClick={onMudarGrupo} style={{width:"100%",padding:"12px",borderRadius:10,border:"1px solid #262626",background:"#141414",color:"#ffffff",fontWeight:700,fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
            <Icon name="people" size={14}/> Os meus grupos
          </button>
          <button onClick={onEntrarCodigo} style={{width:"100%",padding:"12px",borderRadius:10,border:"1px solid #262626",background:"#141414",color:"#ffffff",fontWeight:700,fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
            <Icon name="key" size={14}/> Entrar noutro grupo
          </button>
          <button onClick={async()=>{ if(await askConfirm("Trocar de conta? Vais ter de entrar outra vez.",{danger:true,confirmLabel:"Trocar"})) onSwitchAccount(); }} style={{width:"100%",padding:"12px",borderRadius:10,border:"1px solid rgba(220,38,38,0.3)",background:"transparent",color:"#f87171",fontWeight:700,fontSize:13,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
            <Icon name="logout" size={14}/> Trocar de conta
          </button>
        </div>

        {/* Reportar problema */}
        <div style={{fontSize:10.5,fontWeight:700,color:"#98a290",letterSpacing:2,marginTop:16,marginBottom:8}}>SUPORTE</div>
        <div style={{marginTop:14}}>
          <button onClick={()=>setBugOpen(v=>!v)} style={{width:"100%",background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"12px 14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
            <span style={{fontSize:13,fontWeight:700,color:"white"}}>🐛 Reportar problema ou sugestão</span>
            <span style={{fontSize:12,color:"#98a290"}}>{bugOpen?"▲":"▼"}</span>
          </button>
          {bugOpen&&<div style={{background:"#141414",border:"1px solid #262626",borderTop:"none",borderRadius:"0 0 12px 12px",padding:"14px",display:"flex",flexDirection:"column",gap:10}}>
            {bugSent?(
              <p style={{fontSize:13,color:"#4ade80",textAlign:"center",fontWeight:700}}>✓ Enviado, obrigado!</p>
            ):(<>
              <div style={{display:"flex",gap:8}}>
                <button onClick={()=>setBugTipo("problema")} style={{flex:1,padding:"9px",borderRadius:8,border:bugTipo==="problema"?"2px solid #ef4444":"1px solid #262626",background:bugTipo==="problema"?"rgba(239,68,68,0.12)":"transparent",color:bugTipo==="problema"?"#f87171":"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer"}}>🐛 Problema</button>
                <button onClick={()=>setBugTipo("sugestao")} style={{flex:1,padding:"9px",borderRadius:8,border:bugTipo==="sugestao"?"2px solid #d4af37":"1px solid #262626",background:bugTipo==="sugestao"?"rgba(212,175,55,0.12)":"transparent",color:bugTipo==="sugestao"?"#d4af37":"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer"}}>💡 Sugestão</button>
              </div>
              <label className="field-label">{bugTipo==="sugestao"?"O que gostavas que mudasse?":"O que aconteceu?"}</label>
              <textarea className="text-input" rows={4} value={bugMsg} onChange={e=>setBugMsg(e.target.value)} placeholder={bugTipo==="sugestao"?"Descreve a tua ideia...":"Descreve o que viste, o mais detalhado possível..."} style={{resize:"vertical",fontFamily:"inherit"}}/>
              <button className="btn-primary" style={{justifyContent:"center"}} onClick={submitBug} disabled={!bugMsg.trim()||bugSending}>
                <Icon name="check" size={15}/> {bugSending?"A ENVIAR...":"ENVIAR"}
              </button>
            </>)}
          </div>}
        </div>

        {/* No fim do Perfil de propósito: quem chega aqui está a explorar a
            app, não está a meio de confirmar presença. */}
        <SegueNos/>

        <div style={{marginTop:18,textAlign:"center"}}>
          <a href="/privacidade" target="_blank" rel="noopener noreferrer" style={{fontSize:11.5,color:"#98a290",textDecoration:"underline"}}>
            Política de Privacidade
          </a>
        </div>
      </div>
    </div>
  );
}

// ── PLAYER VIEW ──────────────────────────────────────────────────────────────
// Convidados que o próprio jogador trouxe: sempre à vista, logo abaixo do
// botão de presença, com um botão "Tirar" com texto (antes era um caixote
// pequeno escondido no fundo de um cartão fechado e ninguém o encontrava).
function OsMeusConvidados({guests,onRemove}) {
  const estado=g=>g.status==="in"?"dentro":g.status==="wait"?"em espera":"convidado";
  return <div style={{background:"#141414",border:"1px dashed #3a3f2e",borderRadius:12,padding:"10px 12px",marginBottom:14}}>
    <div style={{fontSize:11,fontWeight:800,letterSpacing:".06em",color:"#aab3a3",marginBottom:4}}>👤 {guests.length===1?"O TEU CONVIDADO":"OS TEUS CONVIDADOS"}</div>
    {guests.map(g=><div key={g.id} style={{display:"flex",alignItems:"center",gap:8,padding:"6px 0"}}>
      <div className="av-guest">{g.name[0]}</div>
      <span className="guest-row-name">{g.name}</span>
      <span className="tag-guest">{estado(g)}</span>
      <button onClick={async()=>{ if(await askConfirm(`Tirar ${g.name} do jogo?`,{danger:true,confirmLabel:"Tirar"})) onRemove(g.id); }} aria-label={`Tirar ${g.name}`} style={{background:"rgba(239,68,68,0.15)",border:"1px solid rgba(239,68,68,0.35)",borderRadius:8,padding:"7px 12px",color:"#f87171",fontSize:12,fontWeight:800,cursor:"pointer",display:"flex",alignItems:"center",gap:5,flexShrink:0}}><Icon name="trash" size={13}/> Tirar</button>
    </div>)}
  </div>;
}

function PlayerView({gameInfo,cdStr,confirmed,waiting,notYet,naoVao=[],guests,spotsLeft,players,members,debts,messages,mvpVotes,history,piggybank,attendance,lastClosedGame,viewingDate,setViewingDate,historyGame,isViewingHistory,effectiveDate,effectiveCost=3,maxPlayers=12,sportType="futsal",player,onToggle,onAddGuest,onRemoveGuest,onUpdateProfile,onVoteMvp,onRemoveMvpVote,onSendMessage,onUpdatePosition,onLogout,setView,view,mbwayNumber="",isTreasurer=false,treasurerName="",showToast=()=>{},teamConfig={}}) {
  const cfg=sportConfig(sportType);
  const isIn=player.status==="in",isWait=player.status==="wait",isNao=player.status==="nao_vou";
  const [confirming,setConfirming]=useState(false);
  const handleToggle=async(destino,motivo)=>{setConfirming(true);await onToggle(destino,motivo);setTimeout(()=>setConfirming(false),600);};
  const waitPos=waiting.findIndex(p=>p.id===player.id)+1;
  const myGuests=guests.filter(g=>g.invited_by_id===player.id);
  const totalDebt=eur(debts.filter(d=>d.player_id===player.id).reduce((s,d)=>s+Number(d.amount),0));
  const [guestName,setGuestName]=useState("");
  const [guestPosition,setGuestPosition]=useState(cfg.positions[0]);
  return (
    <div className="screen">
      <FieldHeader {...{gameInfo,cdStr,confirmed,notYet,naoVao,waiting,viewingDate,setViewingDate,historyGame,isViewingHistory,effectiveDate,attendance}} maxPlayers={maxPlayers}
        
      />
      <div className="body">
        <div className="topbar">
          <span className="topbar-name">Olá, <strong>{player.name}</strong></span>
          <button className="icon-ghost" aria-label="Sair da conta" title="Sair da conta" onClick={async()=>{ if(await askConfirm("Sair da tua conta neste telemóvel?",{confirmLabel:"Sair"})) onLogout(); }}><Icon name="logout" size={16}/></button>
        </div>
        {totalDebt>0&&(
          <button onClick={()=>setView("financas")} style={{width:"100%",background:"rgba(217,119,6,0.15)",border:"2px solid #d97706",borderRadius:12,padding:"10px 14px",marginBottom:14,display:"flex",alignItems:"center",gap:10,cursor:"pointer",textAlign:"left"}}>
            <Icon name="warn" size={18}/><div style={{flex:1}}><div style={{fontSize:13,fontWeight:800,color:"#fbbf24"}}>Tens {totalDebt}€ em dívida</div><div style={{fontSize:11,color:"#fcd34d"}}>{(()=>{ const minhas=debts.filter(d=>d.player_id===player.id); return minhas.length===1?descDivida(minhas[0].description):`${minhas.length} jogos por pagar · toca para ver`; })()}</div></div><Icon name="right" size={14}/>
          </button>
        )}
        <div className={`status-banner sb-${isIn?"in":isWait?"wait":isNao?"nao":"out"}`}>
          <span className="sb-icon">{isIn?"✅":isWait?"⏳":isNao?"❌":"⚽"}</span>
          <div><div className="sb-title">{isIn?"Confirmado!":isWait?`Lista de espera #${waitPos}`:isNao?"Disseste que não vais":"Ainda não respondeste"}</div><div className="sb-sub">{isIn?"Estás dentro":isWait?"Aguarda vaga":isNao?"Se mudares de ideias, ainda vais a tempo":`${spotsLeft} vagas`}</div></div>
        </div>
        {/* Dizer que não vai é reversível (basta carregar em VOU outra vez),
            por isso passou a ser 1 toque direto em vez de forçar sempre a
            pergunta sobre lesão — quem foi lesão marca isso a seguir, já
            com o estado "não vou" guardado, em vez de ser travado por essa
            pergunta nos 95% das vezes que não há lesão nenhuma.
            Exceção: com gente em espera o lugar passa logo para o próximo e
            deixa de ser reversível — só nesse caso se pede confirmação. */}
        {isIn||isWait?(
          <button className="btn-big btn-red" onClick={async()=>{ if(isIn&&waiting.length>0&&!(await askConfirm(`Há ${waiting.length} em lista de espera. Se saíres, o teu lugar passa logo para o próximo e só voltas a entrar se houver vaga.`,{danger:true,confirmLabel:"Sair do jogo"}))) return; handleToggle("nao_vou"); }} style={{opacity:confirming?0.7:1,transform:confirming?"scale(0.97)":"scale(1)",transition:"all 0.15s"}}>
            {confirming?"⏳ A processar...":<><Icon name="x" size={18}/> NÃO VOU</>}
          </button>
        ):isNao?(
          <>
            <button className="btn-big btn-green" onClick={()=>handleToggle("in")} style={{opacity:confirming?0.7:1,transform:confirming?"scale(0.97)":"scale(1)",transition:"all 0.15s"}}>
              {confirming?"⏳ A processar...":<><Icon name="check" size={18}/> VOU</>}
            </button>
            {!player.absence_reason&&<button onClick={()=>handleToggle("nao_vou","lesionado")} style={{background:"none",border:"none",color:"#aab3a3",fontSize:13,textDecoration:"underline",padding:"4px 0 14px",cursor:"pointer",width:"100%",textAlign:"center"}}>🤕 Foi lesão? Marcar</button>}
          </>
        ):(
          <div style={{display:"flex",gap:8,marginBottom:14}}>
            <button className="btn-big btn-green" onClick={()=>handleToggle("in")} style={{flex:1,marginBottom:0,opacity:confirming?0.7:1,transform:confirming?"scale(0.97)":"scale(1)",transition:"all 0.15s"}}>
              {confirming?"⏳":<><Icon name="check" size={18}/> VOU</>}
            </button>
            <button className="btn-big btn-nao" onClick={()=>handleToggle("nao_vou")} style={{flex:1,marginBottom:0,opacity:confirming?0.7:1,transform:confirming?"scale(0.97)":"scale(1)",transition:"all 0.15s"}}>
              {confirming?"⏳":<><Icon name="x" size={18}/> NÃO VOU</>}
            </button>
          </div>
        )}
          {!isIn&&!isWait&&!isNao&&<p style={{fontSize:12,color:"#aab3a3",margin:"-4px 0 14px",textAlign:"center",lineHeight:1.5}}>Se não vais, diz que <strong style={{color:"#f0f0f0"}}>não vais</strong> — o grupo conta contigo para saber quantos somos.</p>}
        {/* Só convidados confirmados ("in") entram na conta — um convidado
            que ficou em espera não vai jogar, não gera dívida nenhuma, e
            cobrá-lo já no valor do MBWay estava a inflar o que a pessoa via
            para pagar. */}
        {isIn&&!player.paid&&mbwayNumber&&<MBWayButton number={mbwayNumber} amount={eur(effectiveCost*(1+guests.filter(g=>g.invited_by_id===player.id&&g.status==="in"&&!g.paid).length))} treasurerName={treasurerName}/>}
        {myGuests.length>0&&<OsMeusConvidados guests={myGuests} onRemove={onRemoveGuest}/>}
        {isTreasurer&&<TreasurerPanel confirmed={confirmed} players={players} gameInfo={gameInfo} debts={debts} piggybank={piggybank} effectiveCost={effectiveCost} groupId={gameInfo.group_id} showToast={showToast} setView={setView} player={player}/>}
        {/* Abaixo do botão de confirmar presença de propósito: o aviso é
            importante, mas não ao ponto de empurrar para fora do ecrã aquilo a
            que a pessoa vem à app. */}
        <AvisoNotificacoes playerId={player.id} groupId={gameInfo.group_id}/>
        <RotatingHighlights members={members} history={history} mvpVotes={mvpVotes} confirmed={confirmed} gameInfo={gameInfo} maxPlayers={maxPlayers} maxItems={1}/>
        {/* Botões rápidos */}
        <div style={{display:"flex",gap:8,marginBottom:14}}>
          <button onClick={()=>setView("chat")} style={{flex:1,padding:"10px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6,position:"relative"}}>
            💬 Chat
            {temMensagemNaoLida(messages,gameInfo.group_id,player.id)&&<span style={{position:"absolute",top:4,right:8,width:7,height:7,background:"#dc2626",borderRadius:"50%"}}/>}
          </button>
          <button onClick={()=>setView("novidades")} style={{flex:1,padding:"10px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6,position:"relative"}}>
            {APITO_GRUPOS.includes(Number(gameInfo?.group_id))?"📰 Jornal da semana":"📣 Novidades"}
            {(APITO_GRUPOS.includes(Number(gameInfo?.group_id))?edicaoApitoNova(history,gameInfo?.group_id):temNovidadeNaoLida(player.id))&&<span style={{position:"absolute",top:4,right:8,width:7,height:7,background:"#dc2626",borderRadius:"50%"}}/>}
          </button>
        </div>
        <ExpandableCard title={`⚙️ A MINHA POSIÇÃO (${player.position||cfg.positions[0]})`}>
          <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
            {cfg.positions.map(pos=>{
              const active=(player.position||cfg.positions[0])===pos;
              const isGk=pos===cfg.gkPosition;
              return <button key={pos} onClick={()=>onUpdatePosition(pos)} style={{flex:"1 1 auto",minWidth:110,padding:"8px",borderRadius:10,border:`2px solid ${active?(isGk?"#2563eb":"#1ea851"):"#262626"}`,background:active?(isGk?"rgba(37,99,235,0.2)":"rgba(30,168,81,0.2)"):"#141414",fontWeight:800,fontSize:13,cursor:"pointer",color:active?(isGk?"#60a5fa":"#4ade80"):"#aab3a3"}}>{isGk?"🧤":"⚽"} {pos}</button>;
            })}
          </div>
        </ExpandableCard>
        {confirmed.length>=MIN_PLAYERS&&confirmed.some(p=>{const pl=(players||[]).find(pl=>pl.id===p.id);return pl?.team&&pl.team!=="SUB";})&&(
          <ExpandableCard title={confirmed.length>=15?"🏆 EQUIPAS (3 de 5)":"⚽ EQUIPAS"}>
            <AutoTeamsDisplay confirmed={confirmed} players={players} teamConfig={teamConfig}/>
          </ExpandableCard>
        )}
        {(()=>{
          const ctx=mvpVotingContext(gameInfo,confirmed,lastClosedGame,player.id);
          if(!ctx) return null;
          const myVote = mvpVotes.find(v=>v.voter_id===player.id&&v.game_date===ctx.gameDate);
          return (
            <div style={{background:"#141414",border:"1px solid #262626",borderRadius:14,padding:14,marginBottom:8}}>
              <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10}}>
                <span style={{fontSize:22}}>⭐</span>
                <div>
                  <div style={{fontSize:14,fontWeight:800,color:"white"}}>{ctx.isPastGame?"MVP da semana passada":(myVote?"Já votaste!":"Vota no MVP do jogo!")}</div>
                  <div style={{fontSize:11,color:"#aab3a3"}}>{ctx.isPastGame?"Última oportunidade de votar no jogo anterior":(myVote?"Obrigado pelo teu voto":"Quem foi o melhor jogador hoje?")}</div>
                </div>
              </div>
              <MvpVote confirmed={ctx.confirmed} mvpVotes={mvpVotes} currentUserId={player.id} gameDate={ctx.gameDate} onVote={vid=>onVoteMvp(vid,ctx.gameDate)} onRemoveVote={()=>onRemoveMvpVote(ctx.gameDate)} isPastGame={ctx.isPastGame} closedAt={ctx.closedAt}/>
            </div>
          );
        })()}
        <PartilharApp lastClosedGame={lastClosedGame} userId={player.id}/>
        <ExpandableCard title={`📋 LISTA DO JOGO (${confirmed.length})`}>
          <ConfirmedList confirmed={confirmed} debts={debts} players={players} cost={gameInfo.cost_per_player||COST}/>
          {waiting.length>0&&<><p className="section-label" style={{marginTop:10}}><Icon name="clock" size={12}/> LISTA DE ESPERA</p><NotaEsperaConvidados waiting={waiting} gameInfo={gameInfo}/><div className="player-list">{waiting.map((p,i)=><div key={p.id} className="list-row"><span className="list-num">{i+1}</span><Avatar player={players.find(pl=>pl.id===p.id)||p} size={28}/><div className="list-info" style={{marginLeft:4}}><span className="list-name">{p.name}</span><EsperaAte p={p} gameInfo={gameInfo}/></div></div>)}</div></>}
          {/* Quem ainda não respondeu e quem não vai: os nomes, não só a
              contagem — a malta vê quem falta responder. O admin já via. */}
          {notYet.length>0&&<ExpandableListSection label={`❓ ${notYet.length} sem resposta`} color="#aab3a3"><div className="player-list">{notYet.map(p=><div key={p.id} className="list-row"><Avatar player={(players||[]).find(pl=>pl.id===p.id)||p} size={26}/><span className="list-name" style={{marginLeft:4}}>{p.name}</span></div>)}</div></ExpandableListSection>}
          {naoVao.length>0&&<ExpandableListSection label={`❌ ${naoVao.length} não ${naoVao.length===1?"vai":"vão"}`} color="#d6a1a1"><div className="player-list">{naoVao.map(p=><div key={p.id} className="list-row"><Avatar player={(players||[]).find(pl=>pl.id===p.id)||p} size={26}/><span className="list-name" style={{marginLeft:4}}>{p.name}{p.absence_reason==="lesionado"&&" 🤕"}</span></div>)}</div></ExpandableListSection>}
        </ExpandableCard>
        <ExpandableCard title="👤 CONVIDADOS">
          <ListaConvidados guests={guests} gameInfo={gameInfo}/>
        </ExpandableCard>
        <ExpandableCard title="👤 CONVIDAR ALGUÉM">
          {spotsLeft===0&&<div className="guest-locked">🔒 Jogo cheio — convidado vai para lista de espera</div>}
          <>
            <AvisoConvidados n={myGuests.length} custo={gameInfo.cost_per_player||COST}/>
            {confirmed.length<MIN_PLAYERS&&<div className="guest-hint">⚠️ Membros têm prioridade.</div>}
            <div>
              <div className="add-guest-row" style={{marginBottom:6}}>
                <input className="text-input" placeholder="Nome do convidado..." value={guestName} onChange={e=>setGuestName(e.target.value)} onKeyDown={e=>e.key==="Enter"&&(onAddGuest(guestName,guestPosition),setGuestName(""))}/>
                <button className="btn-add" onClick={()=>{onAddGuest(guestName,guestPosition);setGuestName("");}}><Icon name="plus" size={16}/></button>
              </div>
              <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
                {cfg.positions.map(pos=>{
                  const active=guestPosition===pos;
                  const isGk=pos===cfg.gkPosition;
                  return <button key={pos} onClick={()=>setGuestPosition(pos)} style={{flex:"1 1 auto",minWidth:90,padding:"6px",borderRadius:8,border:`1px solid ${active?(isGk?"#2563eb":"#1ea851"):"#262626"}`,background:active?(isGk?"rgba(37,99,235,0.15)":"rgba(30,168,81,0.15)"):"#141414",color:active?(isGk?"#93c5fd":"#4ade80"):"#aab3a3",fontSize:11,fontWeight:700,cursor:"pointer"}}>{isGk?"🧤":"⚽"} {pos}</button>;
                })}
              </div>
            </div>
            
          </>
        </ExpandableCard>
        <div style={{height:70}}/>
      </div>
      <BottomNav view={view} setView={setView} isAdmin={false} hasDebts={debts.filter(d=>d.player_id===player.id).length>0} unreadChat={false} showToast={showToast}/>
    </div>
  );
}

// ── MBWAY BUTTON ─────────────────────────────────────────────────────────────
function MBWayButton({number, amount, treasurerName=""}) {
  const [copied, setCopied] = useState(false);
  const [showNumber, setShowNumber] = useState(false);

  const handleMBWay = () => {
    const clean = number.replace(/\s+/g,"");
    // Tentar deep link primeiro
    const mbwayLink = `mbway://payment?phoneNumber=${clean}&amount=${amount}&currency=EUR&description=Hoje%20H%C3%A1%20Jogo`;
    window.location.href = mbwayLink;
    // Mostrar número após 1.5s (se não abriu o MBWay)
    setTimeout(()=>setShowNumber(true), 1500);
  };

  const handleCopy = () => {
    navigator.clipboard?.writeText(number.replace(/\s+/g,""));
    setCopied(true);
    setTimeout(()=>setCopied(false), 2000);
  };

  return (
    <div style={{marginTop:8}}>
      <button onClick={handleMBWay} className="btn-big" style={{background:"linear-gradient(135deg,#7c3aed,#5b21b6)",border:"none",color:"white",display:"flex",alignItems:"center",justifyContent:"center",gap:10}}>
        <span style={{fontSize:20}}>💳</span>
        <span>PAGAR {amount}€ VIA MBWAY{treasurerName?" a "+treasurerName:""}</span>
      </button>
      {showNumber&&(
        <div style={{background:"#141414",border:"1px solid #7c3aed",borderRadius:12,padding:"12px 14px",marginTop:6,display:"flex",alignItems:"center",justifyContent:"space-between"}}>
          <div>
            <div style={{fontSize:10,color:"#98a290",marginBottom:2}}>NÚMERO MBWAY</div>
            <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:22,color:"#c4b5fd",letterSpacing:2}}>{number}</div>
            <div style={{fontSize:10,color:"#98a290",marginTop:2}}>Valor: {amount}€</div>
          </div>
          <button onClick={handleCopy} style={{background:"rgba(124,58,237,0.15)",border:"1px solid #7c3aed",borderRadius:8,padding:"8px 12px",color:copied?"#4ade80":"#c4b5fd",fontWeight:700,fontSize:11,cursor:"pointer"}}>
            {copied?"✓ Copiado!":"Copiar"}
          </button>
        </div>
      )}
    </div>
  );
}

// ── EXPANDABLE LIST SECTION ───────────────────────────────────────────────────
function ExpandableListSection({label, color="#4ade80", children}) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{marginBottom:8,marginTop:8}}>
      <button onClick={()=>setOpen(v=>!v)} style={{width:"100%",background:`rgba(255,255,255,0.03)`,border:`1px solid #262626`,borderRadius:12,padding:"10px 14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
        <span style={{fontSize:13,fontWeight:700,color}}>{label}</span>
        <span style={{fontSize:12,color:"#98a290"}}>{open?"▲":"▼"}</span>
      </button>
      {open&&<div style={{marginTop:4}}>{children}</div>}
    </div>
  );
}

// ── EXPANDABLE CONFIRMED (ADMIN) ─────────────────────────────────────────────
function ExpandableConfirmed({confirmed, onTogglePaid, debts, players, cost}) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{marginBottom:8}}>
      <button onClick={()=>setOpen(v=>!v)} style={{width:"100%",background:"rgba(30,168,81,0.15)",border:"1px solid rgba(30,168,81,0.3)",borderRadius:12,padding:"10px 14px",cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:open?8:0}}>
        <span style={{fontSize:13,fontWeight:700,color:"#4ade80"}}>✅ {confirmed.length} confirmados</span>
        <span style={{fontSize:12,color:"#4ade80"}}>{open?"▲":"▼"}</span>
      </button>
      {open&&<ConfirmedList confirmed={confirmed} onTogglePaid={onTogglePaid} isAdmin debts={debts} players={players} cost={cost}/>}
    </div>
  );
}

// ── ADMIN VIEW ───────────────────────────────────────────────────────────────
// "Apito final": fechar o jogo em passos, uma pergunta de cada vez, em vez de
// um botão vermelho e uma pergunta de vencedor espalhada por três ecrãs.
//   1. Resultado — só se houve equipas (antes perguntava-se mesmo sem sorteio)
//   2. Contas — o que fica por cobrar e a quem, para não haver surpresas
//   3. Confirmar
function FecharJogoGuiado({confirmed=[],gameInfo,sportType,teamConfig={},winnerInicial=null,onFechar}) {
  const [passo,setPasso]=useState(0);
  const [vencedor,setVencedor]=useState(winnerInicial);
  const custo=gameInfo.cost_per_player||COST;
  const equipas=["A","B","C"].slice(0,numTeamsFor(confirmed.length,sportType));
  const houveEquipas=confirmed.some(p=>p.team&&p.team!=="SUB")&&confirmed.length>=sportConfig(sportType).teamSize*2;
  const pagos=confirmed.filter(p=>p.paid);
  // Quem fica a dever: cada membro pelo seu lugar, e cada convidado por quem o trouxe.
  const porPessoa={};
  confirmed.filter(p=>!p.paid).forEach(p=>{
    const donoId=p.is_guest?p.invited_by_id:p.id;
    const nome=p.is_guest?p.invited_by:p.name;
    if(!donoId) return;
    const d=porPessoa[donoId]||(porPessoa[donoId]={nome,proprio:0,convidados:0});
    if(p.is_guest) d.convidados++; else d.proprio++;
  });
  const devedores=Object.values(porPessoa).sort((a,b)=>(b.proprio+b.convidados)-(a.proprio+a.convidados));
  const porCobrar=eur(devedores.reduce((s,d)=>s+(d.proprio+d.convidados)*custo,0));
  const aindaNaoAconteceu=gameInfo.date&&new Date(`${gameInfo.date}T${gameInfo.time||"00:00"}`)>new Date();
  const caixa={background:"#141414",border:"1px solid #262626",borderRadius:12,padding:14,marginTop:14};
  const botao={flex:1,justifyContent:"center"};
  const primeiroPasso=houveEquipas?1:2;
  if(passo===0) return <button className="btn-danger-full" style={{marginTop:14}} onClick={()=>setPasso(primeiroPasso)}>🏁 Apito final — fechar o jogo</button>;
  const avisos=<>
    {confirmed.length===0&&<p style={{fontSize:12,fontWeight:700,color:"#fbbf24",margin:"0 0 8px"}}>⚠️ Ninguém confirmou este jogo.</p>}
    {aindaNaoAconteceu&&<p style={{fontSize:12,fontWeight:700,color:"#fbbf24",margin:"0 0 8px"}}>⚠️ Este jogo ainda não aconteceu.</p>}
  </>;
  if(passo===1) return (
    <div style={caixa}>
      <p style={{fontSize:11,color:"#aab3a3",fontWeight:700,letterSpacing:1,margin:"0 0 4px"}}>PASSO 1 DE 2</p>
      <p style={{fontSize:15,fontWeight:800,color:"#fff",margin:"0 0 10px"}}>Quem ganhou?</p>
      <div style={{display:"flex",gap:8,marginBottom:10}}>
        {equipas.map(t=>(
          <button key={t} onClick={()=>setVencedor(vencedor===t?null:t)} style={{flex:1,padding:"12px 10px",borderRadius:10,border:`1px solid ${vencedor===t?"#d97706":"#2e3324"}`,background:vencedor===t?"rgba(217,119,6,0.15)":"#0f0f0f",fontWeight:800,fontSize:14,cursor:"pointer",color:"#fff"}}>
            {vencedor===t?"🏆 ":""}{teamLabel(teamConfig,t)}
          </button>
        ))}
      </div>
      <p style={{fontSize:12,color:"#aab3a3",margin:"0 0 12px"}}>Podes deixar em branco e registar mais tarde no Histórico.</p>
      <div style={{display:"flex",gap:8}}>
        <button className="btn-primary" style={{...botao,background:"#262626",boxShadow:"none"}} onClick={()=>setPasso(0)}>Cancelar</button>
        <button className="btn-primary" style={botao} onClick={()=>setPasso(2)}>Seguinte →</button>
      </div>
    </div>
  );
  return (
    <div style={caixa}>
      <p style={{fontSize:11,color:"#aab3a3",fontWeight:700,letterSpacing:1,margin:"0 0 4px"}}>{houveEquipas?"PASSO 2 DE 2":"ÚLTIMO PASSO"}</p>
      <p style={{fontSize:15,fontWeight:800,color:"#fff",margin:"0 0 10px"}}>Contas do jogo</p>
      {avisos}
      <div style={{display:"flex",gap:20,marginBottom:10}}>
        <div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:"#4ade80",lineHeight:1}}>{eur(pagos.length*custo)}€</div><div style={{fontSize:11,color:"#aab3a3"}}>já recebido ({pagos.length})</div></div>
        <div><div style={{fontFamily:"'Bebas Neue',cursive",fontSize:26,color:porCobrar>0?"#f87171":"#fff",lineHeight:1}}>{porCobrar}€</div><div style={{fontSize:11,color:"#aab3a3"}}>fica por cobrar</div></div>
      </div>
      {devedores.length>0&&<div style={{marginBottom:12}}>
        {devedores.map(d=>(
          <div key={d.nome} style={{display:"flex",justifyContent:"space-between",gap:8,fontSize:13,padding:"6px 0",borderTop:"1px solid #262626"}}>
            <span style={{color:"#fff",fontWeight:700}}>{d.nome}</span>
            <span style={{color:"#a3a897",textAlign:"right"}}>{[d.proprio>0&&"ele próprio",d.convidados>0&&`${d.convidados} ${d.convidados===1?"convidado":"convidados"}`].filter(Boolean).join(" + ")} · <strong style={{color:"#f87171"}}>{eur((d.proprio+d.convidados)*custo)}€</strong></span>
          </div>
        ))}
      </div>}
      <p style={{fontSize:11,color:"#aab3a3",margin:"0 0 12px"}}>Vai guardar no histórico, registar estas dívidas e limpar as presenças.{vencedor?` Vencedor: ${teamLabel(teamConfig,vencedor)}.`:""}</p>
      <div style={{display:"flex",gap:8}}>
        <button className="btn-primary" style={{...botao,background:"#262626",boxShadow:"none"}} onClick={()=>houveEquipas?setPasso(1):setPasso(0)}>{houveEquipas?"← Voltar":"Cancelar"}</button>
        <button className="btn-primary" style={{...botao,background:"transparent",border:"1px solid #dc2626",color:"#f87171",boxShadow:"none"}} onClick={()=>{onFechar(vencedor);setPasso(0);}}>🏁 Fechar jogo</button>
      </div>
    </div>
  );
}

function AdminView({gameInfo,cdStr,confirmed,waiting,notYet,naoVao=[],guests,spotsLeft,players,members,history,piggybank,debts,messages,mvpVotes,attendance,lastClosedGame,viewingDate,setViewingDate,historyGame,isViewingHistory,effectiveDate,currentUser,adminTab,setAdminTab,onTogglePaid,onRemovePlayer,onAddPlayer,onChangePassword,onResetGame,onReiniciarLista,onTogglePresence,onSwapPresence,onAddGuest,onRemoveGuest,onUpdateGameInfo,onUpdatePosition,onAddDebt,onPayDebt,onClearHistory,onSendPush,onReassignTeams,onSendMessage,onVoteMvp,onRemoveMvpVote,onLogout,showToast,setView,view,groupId=null,treasurerId=null,treasurerName="",maxPlayers=12,sportType="futsal",autoReassignTeams=true,rentPerGame=DEFAULT_RENT,onMovePlayer,teamConfig={}}) {
  const cfg=sportConfig(sportType);
  const myself=players.find(p=>p.id===currentUser.id)||currentUser;
  const isAdminIn=myself.status==="in",isAdminWait=myself.status==="wait",isAdminNao=myself.status==="nao_vou";
  const [confirmingSelf,setConfirmingSelf]=useState(false);
  const handleSelfToggle=async(destino,motivo)=>{setConfirmingSelf(true);await onTogglePresence(currentUser.id,destino,motivo);setTimeout(()=>setConfirmingSelf(false),600);};
  const [newName,setNewName]=useState("");
  const [newUsername,setNewUsername]=useState("");
  const [newPhone,setNewPhone]=useState("");
  const [newPass,setNewPass]=useState("");
  const [editPassId,setEditPassId]=useState(null);
  const [editPassVal,setEditPassVal]=useState("");
  const [passDefinida,setPassDefinida]=useState(null);
  const [guestName,setGuestName]=useState("");
  const [guestPosition,setGuestPosition]=useState(cfg.positions[0]);
  const [buscaJogador,setBuscaJogador]=useState("");
  const [editLoc,setEditLoc]=useState(gameInfo.location);
  const [editDate,setEditDate]=useState(gameInfo.date);
  const [editTime,setEditTime]=useState(gameInfo.time);
  const [editAppName,setEditAppName]=useState(gameInfo.app_name||"Hoje Há Jogo");
  const [editCost,setEditCost]=useState(gameInfo.cost_per_player||3);
  // A antiga secção "Configurações" era um único formulário com ~40 campos
  // e um só botão — dividida em 3 blocos, cada um com o seu próprio estado
  // de "há alterações" e o seu próprio "guardar", para mudar só o local do
  // jogo não obrigar a rever (nem arriscar tocar) no resto.
  const [editedNome,setEditedNome]=useState(false);
  const [editedJogo,setEditedJogo]=useState(false);
  const [editedFormato,setEditedFormato]=useState(false);
  const [winnerTeam,setWinnerTeam]=useState(null);
  const [showReset,setShowReset]=useState(false);
  const [editGameDays,setEditGameDays]=useState(null);
  const [showClearConfirm,setShowClearConfirm]=useState(false);
  const [inviteCode,setInviteCode]=useState("");
  const [mbwayNumber,setMbwayNumber]=useState("");
  const [mbwaySaved,setMbwaySaved]=useState(false);
  const [editMaxPlayers,setEditMaxPlayers]=useState(12);
  const [editGuestHours,setEditGuestHours]=useState(31.5);
  const [editSportType,setEditSportType]=useState(sportType);
  useEffect(()=>{ setEditSportType(sportType); },[sportType]);
  const [editRent,setEditRent]=useState(rentPerGame);
  useEffect(()=>{ setEditRent(rentPerGame); },[rentPerGame]);
  const [editAutoReassign,setEditAutoReassign]=useState(autoReassignTeams);
  const [editNumEquipas,setEditNumEquipas]=useState(null);
  const [editFechado,setEditFechado]=useState(false); // grupo fechado: o admin aprova cada entrada
  useEffect(()=>{ setEditAutoReassign(autoReassignTeams); },[autoReassignTeams]);
  const [editTeamConfig,setEditTeamConfig]=useState(teamConfig);
  useEffect(()=>{ setEditTeamConfig(teamConfig); },[teamConfig]);
  // O cartão do convite dependia de uma marca guardada no telemóvel, lida e
  // apagada no mesmo instante: bastava recarregar a página uma vez e nunca mais
  // se via o código. Pior ainda, aparecia por baixo do tutorial de boas-vindas,
  // que para um admin tem dez ecrãs — a pessoa saltava-o e o convite já lá não
  // estava.
  //
  // Agora a regra é o próprio estado do grupo: enquanto o admin for o único lá
  // dentro, o convite fica à vista. Desaparece sozinho quando entrar alguém,
  // que é exactamente quando deixa de ser preciso.
  const [newGroupCode,setNewGroupCode]=useState(()=>{ const c=localStorage.getItem("hhb_new_group_code"); if(c) localStorage.removeItem("hhb_new_group_code"); return c||null; });
  const [conviteFechado,setConviteFechado]=useState(false);
  const grupoVazio=members.length<=1;
  const codigoParaConvidar=newGroupCode||inviteCode;
  const mostrarConvite=!conviteFechado&&!!codigoParaConvidar&&(grupoVazio||!!newGroupCode);
  const [codeCopied,setCodeCopied]=useState(false);
  const [pendingCount,setPendingCount]=useState(0);
  const [pwResetCount,setPwResetCount]=useState(0);

  const gid=groupId||currentUser?.group_id;
  useEffect(()=>{
    if(!gid) return;
    const loadCount=()=>supabase.from("player_groups").select("player_id").eq("group_id",gid).eq("membership_status","pending").then(({data})=>setPendingCount(data?.length||0));
    loadCount();
    const ch=supabase.channel("pg_pending_count_ch").on("postgres_changes",{event:"*",schema:"public",table:"player_groups"},loadCount).subscribe();
    return()=>supabase.removeChannel(ch);
  },[gid]);

  useEffect(()=>{
    const loadPwCount=()=>supabase.from("password_reset_requests").select("id").eq("status","pending").then(({data})=>setPwResetCount(data?.length||0));
    loadPwCount();
    const ch=supabase.channel("pw_reset_count_ch").on("postgres_changes",{event:"*",schema:"public",table:"password_reset_requests"},loadPwCount).subscribe();
    return()=>supabase.removeChannel(ch);
  },[]);

  useEffect(()=>{setEditLoc(gameInfo.location);setEditDate(gameInfo.date);setEditTime(gameInfo.time);setEditAppName(gameInfo.app_name||"Hoje Há Jogo");setEditCost(gameInfo.cost_per_player||3);},[gameInfo]);
  useEffect(()=>{
    if(!currentUser?.group_id) return;
    supabase.from("groups").select("game_days").eq("id",groupId||currentUser.group_id).maybeSingle().then(({data})=>{ if(data?.game_days) setEditGameDays(data.game_days.map(Number)); else setEditGameDays([3]); });
  },[currentUser?.group_id]);

  // Buscar código do grupo
  useEffect(()=>{
    if(!currentUser?.group_id) return;
    supabase.from("groups").select("invite_code,mbway_number,max_players,guest_release_minutes,aprovar_entradas,num_equipas").eq("id",groupId||currentUser.group_id).maybeSingle().then(({data})=>{ if(data){ setInviteCode(data.invite_code); setEditFechado(!!data.aprovar_entradas); setEditNumEquipas(data.num_equipas??null); setMbwayNumber(data.mbway_number||""); setEditMaxPlayers(data.max_players||12); setEditGuestHours((data.guest_release_minutes??1890)/60); } });
  },[currentUser?.group_id]);


  const handleCopyCode = () => {
    navigator.clipboard.writeText(inviteCode).then(()=>{setCodeCopied(true);setTimeout(()=>setCodeCopied(false),2500);showToast("Código copiado ✓");});
  };

  const totalPaid=confirmed.filter(p=>p.paid).length;
  const totalUnpaid=confirmed.filter(p=>!p.paid).length;

  return (
    <div className="screen">
      <FieldHeader {...{gameInfo,cdStr,confirmed,notYet,naoVao,waiting,viewingDate,setViewingDate,historyGame,isViewingHistory,effectiveDate,attendance}} maxPlayers={maxPlayers} isAdmin
        
      />
      <div className="body">
        <div className="topbar">
          <span className="topbar-name"><Icon name="shield" size={13}/> <strong>{currentUser.name}</strong> · Admin</span>
          <button className="icon-ghost" aria-label="Sair da conta" title="Sair da conta" onClick={async()=>{ if(await askConfirm("Sair da tua conta neste telemóvel?",{confirmLabel:"Sair"})) onLogout(); }}><Icon name="logout" size={16}/></button>
        </div>
        {!isViewingHistory&&(players||[]).filter(p=>!p.is_guest).length<=1&&<GrupoVazio groupId={gameInfo.group_id} groupName={gameInfo.app_name}/>}




        {/* Os separadores vêm logo no topo. Estavam por baixo do cartão do
            jogo, do convite e dos botões de Chat: era preciso descer um ecrã
            inteiro para lhes chegar (revisão de 15/11). */}
        <div className="tabs" style={{flexWrap:"wrap"}}>
          {[
            ["jogo","⚽ Jogo"],
            ["equipas","🎲 Equipas"],
            ["jogadores","👥 Jogadores"],
            ["historico","📋 Histórico"],
            ["gerir","⚙️ Gerir"],
          ].map(([k,l])=>(
            <button key={k} className={`tab ${adminTab===k?"tab-active":""}`} onClick={()=>setAdminTab(k)} style={{position:"relative"}}>
              {l}
              {k==="gerir"&&pendingCount>0&&(
                <span style={{position:"absolute",top:1,right:6,background:"#dc2626",color:"white",borderRadius:"50%",minWidth:16,height:16,padding:"0 3px",fontSize:9.5,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",lineHeight:1}}>{pendingCount}</span>
              )}
              {k==="jogadores"&&pwResetCount>0&&(
                <span style={{position:"absolute",top:1,right:6,background:"#dc2626",color:"white",borderRadius:"50%",minWidth:16,height:16,padding:"0 3px",fontSize:9.5,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"center",lineHeight:1}}>{pwResetCount}</span>
              )}
            </button>
          ))}
        </div>

        {/* Pedidos de entrada também aqui, e não só em "Gerir": no teste de
            08/11 o ecrã principal dizia "estás sozinho neste grupo" com dois
            jogadores à espera de aprovação. Em "Gerir" já aparece lá. */}
        {adminTab!=="gerir"&&<PendingRequestsPanel groupId={gid} showToast={showToast}/>}
        {/* Banner código novo grupo — aparece só quando se cria um grupo */}
        {mostrarConvite&&(
          <div style={{background:"#141414",border:"1px solid #262626",borderRadius:16,padding:"20px",marginBottom:14,textAlign:"center"}}>
            <div style={{fontSize:11,fontWeight:700,color:"#aab3a3",letterSpacing:2,marginBottom:8}}>
              {grupoVazio?"ESTÁS SOZINHO NESTE GRUPO":"O CÓDIGO DO TEU GRUPO É"}
            </div>
            <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:48,color:"white",letterSpacing:8,marginBottom:4}}>{codigoParaConvidar}</div>
            <div style={{fontSize:12,color:"#aab3a3",marginBottom:14}}>
              {grupoVazio?"Chama a malta — sem jogadores não há jogo":"Partilha com os teus jogadores para entrarem"}
            </div>
            <BotaoWhatsApp code={codigoParaConvidar} groupName={gameInfo?.app_name} style={{marginBottom:8}}/>
            <div style={{display:"flex",gap:8,marginBottom:10}}>
              <button onClick={()=>{navigator.clipboard.writeText(inviteMessage(codigoParaConvidar,gameInfo?.app_name));showToast("Convite copiado ✓");}} style={{flex:1,padding:"10px",background:"rgba(212,175,55,0.1)",border:"1px solid #d4af37",borderRadius:10,color:"#d4af37",fontWeight:700,fontSize:12,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                <Icon name="copy" size={14}/> Copiar
              </button>
              <button onClick={()=>{const t=inviteMessage(codigoParaConvidar,gameInfo?.app_name);if(navigator.share){navigator.share({title:"Hoje Há Jogo",text:t}).catch(()=>{});}else{navigator.clipboard.writeText(t);showToast("Convite copiado ✓");}}} style={{flex:1,padding:"10px",background:"#d4af37",border:"none",borderRadius:10,color:"#0a0b08",fontWeight:800,fontSize:12,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                <Icon name="share" size={14}/> Outras apps
              </button>
            </div>
            {/* Só deixamos fechar quando já há gente no grupo. Com o grupo
                vazio, este cartão é a coisa mais útil do ecrã. */}
            {!grupoVazio&&<button onClick={()=>{setNewGroupCode(null);setConviteFechado(true);}} style={{background:"transparent",border:"none",color:"#98a290",fontSize:11,cursor:"pointer"}}>Fechar</button>}
          </div>
        )}

        {/* Depois do cartão de convite: com o grupo vazio, chamar a malta vem
            primeiro. */}
        <AvisoNotificacoes playerId={currentUser.id} groupId={gameInfo?.group_id}/>

        <RotatingHighlights members={members} history={history} mvpVotes={mvpVotes} confirmed={confirmed} gameInfo={gameInfo} maxPlayers={maxPlayers} maxItems={1}/>

        {/* Botões rápidos Chat e Zona */}
        <div style={{display:"flex",gap:8,marginBottom:8}}>
          <button onClick={()=>setView("chat")} style={{flex:1,padding:"10px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6,position:"relative"}}>
            💬 Chat
            {temMensagemNaoLida(messages,gameInfo?.group_id,currentUser.id)&&<span style={{position:"absolute",top:4,right:8,width:7,height:7,background:"#dc2626",borderRadius:"50%"}}/>}
          </button>
          <button onClick={()=>setView("novidades")} style={{flex:1,padding:"10px",background:"#141414",border:"1px solid #262626",borderRadius:12,color:"white",fontSize:13,fontWeight:700,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center",gap:6,position:"relative"}}>
            {APITO_GRUPOS.includes(Number(gameInfo?.group_id))?"📰 Jornal da semana":"📣 Novidades"}
            {(APITO_GRUPOS.includes(Number(gameInfo?.group_id))?edicaoApitoNova(history,gameInfo?.group_id):temNovidadeNaoLida(currentUser.id))&&<span style={{position:"absolute",top:4,right:8,width:7,height:7,background:"#dc2626",borderRadius:"50%"}}/>}
          </button>
        </div>
        {/* O último jogo a sério, não a última linha do histórico: pagar uma
            dívida grava lá uma linha com zero jogadores e a data do próximo
            jogo, que ficava à frente de tudo e fazia esta pergunta desaparecer
            sem ninguém ter respondido a ela. */}
        {/* Só se pergunta quem ganhou quando houve gente para formar equipas —
            antes perguntava-se mesmo num jogo de 6 em que nunca houve sorteio. */}
        {(()=>{ const ultimoJogo=history.find(h=>h.players_count>0); return ultimoJogo&&ultimoJogo.winner_team===null&&ultimoJogo.players_count>=sportConfig(sportType).teamSize*2&&(
          <div style={{background:"rgba(217,119,6,0.12)",border:"1px solid #d97706",borderRadius:14,padding:"14px 16px",marginBottom:14}}>
            <div style={{fontSize:13,fontWeight:800,color:"#fbbf24",marginBottom:10}}>🏆 Qual foi a equipa vencedora do último jogo?</div>
            <div style={{display:"flex",gap:8}}>
              {["A","B","C"].slice(0,numTeamsFor(ultimoJogo.players_count,sportType)).map(t=>(
                <button key={t} onClick={async()=>{
                  await supabase.from("game_history").update({winner_team:t}).eq("id",ultimoJogo.id);
                  showToast(`${teamLabel(teamConfig,t)} registada como vencedora ✓`,"ok",{label:"Anular",fn:async()=>{ await supabase.from("game_history").update({winner_team:null}).eq("id",ultimoJogo.id); window.location.reload(); }});
                  setAdminTab("historico");
                }} style={{flex:1,padding:"12px 10px",borderRadius:10,border:"1px solid #d97706",background:"rgba(217,119,6,0.15)",color:"#ffffff",fontWeight:800,fontSize:14,cursor:"pointer"}}>
                  {teamLabel(teamConfig,t)}
                </button>
              ))}
            </div>
          </div>
        ); })()}

        <GroupStatusCard confirmed={confirmed} notYet={notYet} members={members} players={players} maxPlayers={maxPlayers}/>

        {/* Uma única fila com as 6 secções do admin, em vez de duas barras de
            separadores partidas por vários cartões no meio (convite,
            destaques, aviso de vencedor, estado do grupo) — era fácil não
            perceber que "Dívidas"/"Histórico" eram navegação como o resto.
            Ordem por uso: primeiro o jogo em si (Jogo/Equipas/Jogadores, o
            que se consulta toda a semana), depois gestão (Dívidas/
            Histórico/Gerir, o que se mexe mais raramente). */}
        {adminTab==="jogo"&&<>
          <PedirReforcos spotsLeft={spotsLeft} gameInfo={gameInfo} inviteCode={inviteCode}/>
          <ExpandableCard title={isAdminIn?"✅ Também vais jogar":isAdminWait?"⏳ Estás em espera":isAdminNao?"❌ Disseste que não vais":"⚽ Confirma a tua presença"} defaultOpen={!isAdminIn&&!isAdminWait&&!isAdminNao}>
          <div className={`status-banner sb-${isAdminIn?"in":isAdminWait?"wait":isAdminNao?"nao":"out"}`} style={{marginBottom:10}}>
            <span className="sb-icon">{isAdminIn?"✅":isAdminWait?"⏳":isAdminNao?"❌":"⚽"}</span>
            <div><div className="sb-title">{isAdminIn?"Também vais jogar!":isAdminWait?"Estás na lista de espera":isAdminNao?"Disseste que não vais":"Também vais jogar?"}</div><div className="sb-sub">{isAdminIn?"Estás dentro":isAdminWait?"Aguarda vaga":isAdminNao?"Se mudares de ideias, ainda vais a tempo":"Confirma a tua presença"}</div></div>
          </div>
          {isAdminIn||isAdminWait?(
            <button className="btn-big btn-red" style={{marginBottom:12,opacity:confirmingSelf?0.7:1}} onClick={async()=>{ if(isAdminIn&&waiting.length>0&&!(await askConfirm(`Há ${waiting.length} em lista de espera. Se saíres, o teu lugar passa logo para o próximo e só voltas a entrar se houver vaga.`,{danger:true,confirmLabel:"Sair do jogo"}))) return; handleSelfToggle("nao_vou"); }}>
              {confirmingSelf?"⏳ A processar...":<><Icon name="x" size={18}/> NÃO VOU</>}
            </button>
          ):isAdminNao?(
            <>
              <button className="btn-big btn-green" style={{marginBottom:12,opacity:confirmingSelf?0.7:1}} onClick={()=>handleSelfToggle("in")}>
                {confirmingSelf?"⏳ A processar...":<><Icon name="check" size={18}/> VOU</>}
              </button>
              {!myself.absence_reason&&<button onClick={()=>handleSelfToggle("nao_vou","lesionado")} style={{background:"none",border:"none",color:"#aab3a3",fontSize:13,textDecoration:"underline",padding:"4px 0 14px",cursor:"pointer",width:"100%",textAlign:"center"}}>🤕 Foi lesão? Marcar</button>}
            </>
          ):(
            <div style={{display:"flex",gap:8,marginBottom:14}}>
              <button className="btn-big btn-green" style={{flex:1,marginBottom:0,opacity:confirmingSelf?0.7:1}} onClick={()=>handleSelfToggle("in")}>
                {confirmingSelf?"⏳":<><Icon name="check" size={18}/> VOU</>}
              </button>
              <button className="btn-big btn-nao" style={{flex:1,marginBottom:0,opacity:confirmingSelf?0.7:1}} onClick={()=>handleSelfToggle("nao_vou")}>
                {confirmingSelf?"⏳":<><Icon name="x" size={18}/> NÃO VOU</>}
              </button>
            </div>
          )}
          {!isAdminIn&&!isAdminWait&&!isAdminNao&&<p style={{fontSize:12,color:"#aab3a3",margin:"-4px 0 10px",textAlign:"center",lineHeight:1.5}}>Se não vais, diz que <strong style={{color:"#f0f0f0"}}>não vais</strong> — o grupo conta contigo para saber quantos somos.</p>}
          <div style={{display:"flex",gap:8,marginBottom:14,alignItems:"center",flexWrap:"wrap"}}>
            <span style={{fontSize:11,fontWeight:700,color:"#aab3a3",letterSpacing:1,width:"100%"}}>A TUA POSIÇÃO:</span>
            {cfg.positions.map(pos=>{
              const active=(myself.position||cfg.positions[0])===pos;
              const isGk=pos===cfg.gkPosition;
              return <button key={pos} onClick={()=>onUpdatePosition(pos)} style={{flex:"1 1 auto",minWidth:110,padding:"8px",borderRadius:10,border:`2px solid ${active?(isGk?"#2563eb":"#1ea851"):"#262626"}`,background:active?(isGk?"rgba(37,99,235,0.2)":"rgba(30,168,81,0.2)"):"#141414",fontWeight:800,fontSize:13,cursor:"pointer",color:active?(isGk?"#60a5fa":"#4ade80"):"#aab3a3"}}>{isGk?"🧤":"⚽"} {pos}</button>;
            })}
          </div>
          </ExpandableCard>
          <ExpandableConfirmed confirmed={confirmed} onTogglePaid={onTogglePaid} debts={debts} players={players} cost={gameInfo.cost_per_player||COST}/>
          {/* Tesoureiro */}
          <ExpandableSection icon="💰" title="Tesoureiro" subtitle={treasurerName?`${treasurerName} é o tesoureiro`:"Nomeia o tesoureiro do jogo"}>
            {treasurerName
              ?<div style={{display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <div style={{display:"flex",alignItems:"center",gap:8}}>
                  <span style={{fontSize:16}}>💰</span>
                  <span style={{fontSize:13,fontWeight:700,color:"#d4af37"}}>{treasurerName}</span>
                </div>
                <button onClick={async()=>{
                  await supabase.from("game_info").update({treasurer_id:null,treasurer_name:null}).eq("group_id",groupId);
                  showToast("Tesoureiro removido");
                }} style={{background:"transparent",border:"none",color:"#98a290",fontSize:11,cursor:"pointer"}}>✕ Remover</button>
              </div>
              :<div>
                <div style={{fontSize:11,color:"#98a290",marginBottom:8}}>Nomeia um tesoureiro para este jogo</div>
                <div style={{display:"flex",flexWrap:"wrap",gap:6}}>
                  {members.filter(m=>!m.is_guest).map(m=>(
                    <button key={m.id} onClick={async()=>{
                      await supabase.from("game_info").update({treasurer_id:m.id,treasurer_name:m.name}).eq("group_id",groupId);
                      showToast(`${m.name} nomeado tesoureiro ✓`);
                    }} style={{padding:"6px 12px",borderRadius:20,border:"1px solid #262626",background:"#0f0f0f",color:"white",fontSize:12,cursor:"pointer",fontWeight:600}}>
                      {m.name}
                    </button>
                  ))}
                </div>
              </div>
            }
          </ExpandableSection>
          {waiting.length>0&&<><p className="section-label" style={{marginTop:12}}>⏳ ESPERA</p><NotaEsperaConvidados waiting={waiting} gameInfo={gameInfo}/><div className="player-list">{waiting.map((p,i)=><div key={p.id} className="list-row"><span className="list-num">{i+1}</span><Avatar player={(players||[]).find(pl=>pl.id===p.id)||p} size={26}/><div className="list-info" style={{marginLeft:4}}><span className="list-name">{p.name}</span><EsperaAte p={p} gameInfo={gameInfo}/></div></div>)}</div></>}
          {notYet.length>0&&<ExpandableListSection label={`❓ ${notYet.length} sem resposta`} color="#aab3a3"><div className="player-list">{notYet.map(p=><div key={p.id} className="list-row"><Avatar player={(players||[]).find(pl=>pl.id===p.id)||p} size={26}/><span className="list-name" style={{marginLeft:4}}>{p.name}</span></div>)}</div></ExpandableListSection>}
          {naoVao.length>0&&<ExpandableListSection label={`❌ ${naoVao.length} não ${naoVao.length===1?"vai":"vão"}`} color="#d6a1a1"><div className="player-list">{naoVao.map(p=><div key={p.id} className="list-row"><Avatar player={(players||[]).find(pl=>pl.id===p.id)||p} size={26}/><span className="list-name" style={{marginLeft:4}}>{p.name}{p.absence_reason==="lesionado"&&" 🤕"}</span>{p.paid&&<span style={{marginLeft:"auto",fontSize:11,fontWeight:700,color:"#fbbf24"}}>já pagou {gameInfo.cost_per_player||COST}€</span>}</div>)}</div></ExpandableListSection>}
          {/* Os convidados já aparecem nos confirmados e na espera. A lista
              à parte mostrava cada um segunda vez. */}
          {/* Convidar */}
          <ExpandableSection icon="👤" title="Convidar alguém" subtitle={`${spotsLeft>0?`${spotsLeft} vagas`:"Jogo cheio — lista de espera"}`}>
            {spotsLeft===0&&<div className="guest-locked" style={{marginBottom:8}}>🔒 Jogo cheio — convidado vai para lista de espera</div>}
            <AvisoConvidados n={guests.filter(g=>g.invited_by_id===currentUser.id).length} custo={gameInfo.cost_per_player||COST}/>
            <div>
              <div className="add-guest-row" style={{marginBottom:6}}>
                <input className="text-input" placeholder="Nome do convidado..." value={guestName} onChange={e=>setGuestName(e.target.value)} onKeyDown={e=>e.key==="Enter"&&(onAddGuest(guestName,guestPosition),setGuestName(""))}/>
                <button className="btn-add" onClick={()=>{onAddGuest(guestName,guestPosition);setGuestName("");}}><Icon name="plus" size={16}/></button>
              </div>
              <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
                {cfg.positions.map(pos=>{
                  const active=guestPosition===pos;
                  const isGk=pos===cfg.gkPosition;
                  return <button key={pos} onClick={()=>setGuestPosition(pos)} style={{flex:"1 1 auto",minWidth:90,padding:"6px",borderRadius:8,border:`1px solid ${active?(isGk?"#2563eb":"#1ea851"):"#262626"}`,background:active?(isGk?"rgba(37,99,235,0.15)":"rgba(30,168,81,0.15)"):"#141414",color:active?(isGk?"#93c5fd":"#4ade80"):"#aab3a3",fontSize:11,fontWeight:700,cursor:"pointer"}}>{isGk?"🧤":"⚽"} {pos}</button>;
                })}
              </div>
            </div>
            {/* Os convidados do grupo, com o lixo para os tirar — o mesmo que o
                jogador já tinha na vista dele. O admin vê e remove todos. */}
            {guests.length>0&&<div style={{marginTop:12}}>
              {guests.map(g=><div key={g.id} className="guest-row"><div className="av-guest">{g.name[0]}</div><span className="guest-row-name">{g.name}</span><span className="tag-guest">{g.status==="in"?"dentro":g.status==="wait"?"em espera":"convidado"}</span><button className="icon-danger" aria-label={`Remover ${g.name}`} onClick={async()=>{ if(await askConfirm(`Remover o convidado ${g.name}?`,{danger:true,confirmLabel:"Remover"})) onRemoveGuest(g.id); }}><Icon name="trash" size={12}/></button></div>)}
            </div>}
          </ExpandableSection>
          {(()=>{
            const ctx=mvpVotingContext(gameInfo,confirmed,lastClosedGame,currentUser.id);
            if(!ctx) return null;
            return <MvpVote confirmed={ctx.confirmed} mvpVotes={mvpVotes} currentUserId={currentUser.id} gameDate={ctx.gameDate} onVote={vid=>onVoteMvp(vid,ctx.gameDate)} onRemoveVote={()=>onRemoveMvpVote(ctx.gameDate)} isPastGame={ctx.isPastGame} closedAt={ctx.closedAt}/>;
          })()}
          <PartilharApp lastClosedGame={lastClosedGame} userId={currentUser.id}/>
          <FecharJogoGuiado confirmed={confirmed} gameInfo={gameInfo} sportType={sportType} teamConfig={teamConfig} winnerInicial={winnerTeam} onFechar={onResetGame}/>
          <button onClick={async()=>{ if(await askConfirm("Reiniciar a lista? Todos os jogadores voltam a «sem resposta» e os convidados saem. Não muda mais nada.",{danger:true,confirmLabel:"Reiniciar"})) onReiniciarLista(); }} style={{display:"block",width:"100%",background:"transparent",border:"1px solid #2e3324",borderRadius:10,color:"#c9cdbd",fontSize:13,fontWeight:800,cursor:"pointer",padding:"12px 8px",marginTop:10,minHeight:44,fontFamily:"'DM Sans',sans-serif"}}>🔄 Reiniciar a lista</button>
        </>}

        {adminTab==="equipas"&&<>
          <p className="section-label"><Icon name="people" size={12}/> EQUIPAS AUTOMÁTICAS</p>
          {confirmed.length<MIN_PLAYERS
            ?<div className="guest-locked">⚠️ Precisas de {MIN_PLAYERS} confirmados. ({confirmed.length}/{MIN_PLAYERS})</div>
            :<>
              <div style={{background:"#141414",borderRadius:10,padding:"8px 12px",marginBottom:10,fontSize:12,color:"#4ade80",fontWeight:600}}>{numTeamsFor(confirmed.length,sportType)===3?`🏆 3 equipas de ${cfg.teamSize}`:`⚽ 2 equipas${confirmed.length%2!==0?" + suplentes":""}`}</div>
              <TeamsReveal confirmed={confirmed} players={players} onReassign={onReassignTeams} sportType={sportType} isAdmin={true} onMovePlayer={onMovePlayer} teamConfig={teamConfig}/>
              {confirmed.some(p=>p.team&&p.team!=="SUB")&&<BotaoAcaoWhatsApp emoji="🎽" texto="Partilhar as equipas" mensagem={mensagemEquipas(confirmed,sportType,teamConfig,gameInfo)}/>}
              <p className="section-label" style={{marginTop:14}}><Icon name="trophy" size={12}/> EQUIPA VENCEDORA</p>
              <div style={{display:"flex",gap:8}}>
                {["A","B","C"].slice(0,numTeamsFor(confirmed.length,sportType)).map(t=>(
                  <button key={t} onClick={()=>setWinnerTeam(winnerTeam===t?null:t)} style={{flex:1,padding:"12px 10px",borderRadius:10,border:`2px solid ${winnerTeam===t?"#d97706":"#262626"}`,background:winnerTeam===t?"rgba(217,119,6,0.15)":"#141414",fontWeight:800,fontSize:13,cursor:"pointer",color:winnerTeam===t?"#fbbf24":"#aab3a3"}}>
                    {winnerTeam===t?"🏆":""} {teamLabel(teamConfig,t)}
                  </button>
                ))}
              </div>
              {winnerTeam&&<div style={{background:"rgba(217,119,6,0.15)",borderRadius:10,padding:"10px 14px",marginTop:8,fontSize:13,fontWeight:700,color:"#fbbf24",textAlign:"center"}}>🏆 {teamLabel(teamConfig,winnerTeam)} venceu!</div>}
            </>}
        </>}

        {adminTab==="historico"&&<>
          <p className="section-label"><Icon name="cal" size={12}/> JOGOS ANTERIORES</p>
          {history.filter(h=>h.players_count>0).length===0
            ?<div style={{textAlign:"center",padding:"24px 0",color:"#98a290",fontSize:13}}>Nenhum jogo no histórico</div>
            :history.filter(h=>h.players_count>0).map((h,i)=><HistoricoCard key={i} h={h} groupId={groupId} sportType={sportType} showToast={showToast} reloadAll={()=>window.location.reload()} gameInfo={gameInfo} piggybank={piggybank} isAdmin={!!currentUser?.is_admin} teamConfig={teamConfig}/>)
          }
        </>}
        {adminTab==="jogadores"&&(
          <>
          <PasswordResetRequestsPanel adminId={currentUser.id} showToast={showToast}/>
          {members.length===0&&guests.length===0&&<p className="empty-msg">Ainda não há jogadores neste grupo.</p>}
          {/* Lista ordenada por nome e com busca — com o grupo a crescer,
              encontrar alguém a olho numa lista por ordem de entrada
              deixou de dar, o Luís pediu as duas coisas. */}
          {(members.length+guests.length)>5&&<input className="text-input" style={{marginBottom:10}} placeholder="🔍 Procurar jogador..." value={buscaJogador} onChange={e=>setBuscaJogador(e.target.value)}/>}
          <div className="player-list">
            {/* Membros com conta e convidados na mesma lista — o admin tem de
                conseguir confirmar, trocar e remover qualquer um dos dois,
                não só quem tem conta. Só a password fica de fora, porque
                convidados não têm login. */}
            {[...members,...guests]
              .filter(p=>p.name.toLowerCase().includes(buscaJogador.trim().toLowerCase()))
              .sort((a,b)=>a.name.localeCompare(b.name,"pt"))
              .map(p=>(
              <div key={p.id} className={`list-row ${p.is_guest?"row-guest":""}`} style={{flexWrap:"wrap",paddingBottom:12,alignItems:"flex-start",gap:8}}>
                <Avatar player={players.find(pl=>pl.id===p.id)||p} size={30} style={{marginTop:2}}/>
                <div className="list-info" style={{flex:1,minWidth:0}}>
                  <span className="list-name" style={{display:"block",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{p.name}{p.is_admin&&<span className="admin-chip"> ★</span>}</span>
                  <span className="guest-sub" style={{display:"block",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{p.is_guest?`convidado de ${p.invited_by}`:`@${p.username||"sem-utilizador"} · ${p.total_games||0} jogos`}</span>
                </div>
                <button className={`paid-btn ${p.status==="in"?"paid-yes":p.status==="wait"?"st-wait":p.status==="nao_vou"?"paid-no":"st-none"}`} style={{fontSize:11}} onClick={async()=>{
                  // O admin escolhe para onde vai o jogador. Antes era só um
                  // sim/não: quem estava dentro só podia passar a "não vou".
                  // Convidados não têm "sem resposta": só existem na lista.
                  const saindo=p.status==="in"||p.status==="wait";
                  const opcoes=[
                    !saindo&&{label:"✅ Vai jogar",value:"in",neutral:true},
                    p.status!=="nao_vou"&&{label:"❌ Não vai",value:"nao_vou",neutral:true},
                    !p.is_guest&&p.status!=="out"&&{label:"❓ Sem resposta",value:"out",neutral:true},
                  ].filter(Boolean);
                  // O pagamento só é retirado quando o admin mexe noutra pessoa
                  // que já tinha pago: o aviso só aparece nesse caso.
                  const retiraPago=saindo&&p.paid&&p.id!==currentUser.id;
                  const destino=await askChoice(`Mudar ${p.name} para quê?${retiraPago?" Isto também retira o pagamento dele.":""}`,opcoes);
                  if(destino) onTogglePresence(p.id,destino);
                }}>{p.status==="in"?"✅ Dentro":p.status==="wait"?"⏳ Em espera":p.status==="nao_vou"?"❌ Não vai":"❓ Sem resposta"}</button>
                {p.status==="wait"&&<button className="icon-ghost" onClick={async()=>{
                  const dentro=players.filter(m=>m.status==="in"&&!m.is_admin);
                  if(!dentro.length){ showToast("Não há ninguém dentro para trocar","warn"); return; }
                  const escolhidoId=await askChoice(`Trocar ${p.name} por quem? A pessoa escolhida passa para a lista de espera.`,dentro.map(m=>({label:m.name,value:m.id,neutral:true})));
                  if(escolhidoId) onSwapPresence(p.id,escolhidoId);
                }} aria-label={`Trocar ${p.name} com alguém que está dentro`} title="Trocar com alguém dentro">🔁</button>}
                {!p.is_admin&&<button className="icon-danger" onClick={async()=>{ if(await askConfirm(`Remover ${p.name} do grupo?`,{danger:true,confirmLabel:"Remover"})) (p.is_guest?onRemoveGuest:onRemovePlayer)(p.id); }} aria-label={`Remover ${p.name}`}><Icon name="trash" size={13}/></button>}
                {!p.is_guest&&(editPassId===p.id
                  ?<div style={{width:"100%",marginTop:6}}>
                      {/* A via recomendada: a pessoa escolhe a sua própria
                          password e o admin nunca lhe toca. */}
                      <div style={{display:"flex",gap:6,alignItems:"center",marginBottom:8}}>
                        <BotaoEnviarLink playerId={p.id} nome={p.name} showToast={showToast}/>
                        <span style={{fontSize:11,color:"#aab3a3"}}>ele escolhe a dele</span>
                        <button className="icon-ghost" style={{marginLeft:"auto"}} onClick={()=>setEditPassId(null)} aria-label="Cancelar"><Icon name="x" size={13}/></button>
                      </div>
                      <div style={{fontSize:10.5,color:"#98a290",marginBottom:6}}>ou escreve tu uma:</div>
                      <div style={{display:"flex",gap:6}}>
                        <input className="text-input" style={{flex:1,fontSize:12,padding:"7px 10px"}} placeholder="Nova password..." value={editPassVal} onChange={e=>setEditPassVal(e.target.value)}/>
                        <button className="btn-primary" style={{padding:"7px 10px"}} onClick={async()=>{const guardada=await onChangePassword(p.id,editPassVal); if(guardada){ setPassDefinida({nome:p.name,valor:guardada}); setEditPassId(null); setEditPassVal(""); }}} aria-label="Guardar password"><Icon name="check" size={13}/></button>
                      </div>
                    </div>
                  :<button className="icon-ghost" onClick={()=>{setEditPassId(p.id);setEditPassVal("");}} aria-label={`Mudar password de ${p.name}`}><Icon name="key" size={14}/></button>)}
                {passDefinida?.nome===p.name&&<PasswordDefinida nome={passDefinida.nome} valor={passDefinida.valor} onFechar={()=>setPassDefinida(null)} showToast={showToast}/>}
              </div>
            ))}
          </div>
          </>
        )}

        {adminTab==="gerir"&&<>
          <PendingRequestsPanel groupId={gid} showToast={showToast}/>
          <ExpandableSection icon="🌐" title="Vaga aberta" subtitle="Link para desconhecidos entrarem sem conta, só para este jogo">
            <OpenSlotCard gameInfo={gameInfo} groupId={gid} showToast={showToast}/>
          </ExpandableSection>
          <ExpandableSection icon="📅" title="Nome e dias" subtitle="Nome do grupo e dias habituais de jogo">
            <div style={{marginBottom:12}}>
              <label className="field-label">🏟️ Nome do grupo</label>
              <input className="text-input" value={editAppName} onChange={e=>{setEditAppName(e.target.value);setEditedNome(true);}} placeholder="Nome do grupo/app..."/>
            </div>
            <div style={{marginBottom:4}}>
              <label className="field-label">📅 Dias habituais</label>
              <p style={{fontSize:11,color:"#aab3a3",marginBottom:8}}>Quando o jogo fechar, a data avança para o próximo dia selecionado.</p>
              <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
                {[["Dom",0],["Seg",1],["Ter",2],["Qua",3],["Qui",4],["Sex",5],["Sáb",6]].map(([label,day])=>{
                  const active=(editGameDays||[3]).includes(day);
                  return (
                    <button key={day} onClick={()=>{
                      const curr=editGameDays||[3];
                      const next=active?curr.filter(d=>d!==day):[...curr,day].sort((a,b)=>a-b);
                      if(next.length===0) return;
                      setEditGameDays(next); setEditedNome(true);
                    }} style={{padding:"10px 14px",borderRadius:20,border:`1px solid ${active?"#ffffff":"#262626"}`,background:active?"#262626":"#141414",color:active?"#ffffff":"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer"}}>
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            <button className={`btn-save ${editedNome?"btn-save-active":""}`} disabled={!editedNome} style={{marginTop:12}} onClick={async()=>{
              onUpdateGameInfo({app_name:editAppName});
              if(groupId||currentUser?.group_id){
                const{error}=await supabase.from("groups").update({...(editGameDays?{game_days:editGameDays}:{})}).eq("id",groupId||currentUser.group_id);
                if(error){ showToast("Não foi possível guardar. Tenta outra vez.","err"); return; }
              }
              setEditedNome(false);}}>
              <Icon name="check" size={13}/> {editedNome?"GUARDAR":"TUDO GUARDADO"}
            </button>
          </ExpandableSection>
          <ExpandableSection icon="⚽" title="Jogo" subtitle="Local, data, hora e valores">
            <div style={{marginBottom:4}}>
              <label className="field-label"><Icon name="pin" size={11}/> Local</label>
              <input className="text-input" value={editLoc} onChange={e=>{setEditLoc(e.target.value);setEditedJogo(true);}} style={{marginBottom:8}}/>
              <div className="date-time-row">
                <div style={{flex:1}}><label className="field-label"><Icon name="cal" size={11}/> Data</label><input className="text-input" type="date" value={editDate} onChange={e=>{setEditDate(e.target.value);setEditedJogo(true);}}/></div>
                <div style={{width:100}}><label className="field-label"><Icon name="clock" size={11}/> Hora</label><input className="text-input" type="time" value={editTime} onChange={e=>{setEditTime(e.target.value);setEditedJogo(true);}}/></div>
              </div>
              <label className="field-label" style={{marginTop:8}}>💰 Valor por jogador (€)</label>
              <input className="text-input" type="number" step="0.5" min="0" value={editCost} onChange={e=>{setEditCost(e.target.value);setEditedJogo(true);}} style={{marginBottom:8}}/>
              <label className="field-label" style={{marginTop:8}}>🏟️ Custo do aluguer por jogo (€)</label>
              <p style={{fontSize:11,color:"#aab3a3",marginBottom:6}}>Quanto o grupo paga pelo campo em cada jogo. É isto que o mealheiro desconta.</p>
              <input className="text-input" type="number" step="0.5" min="0" value={editRent} onChange={e=>{setEditRent(e.target.value);setEditedJogo(true);}} style={{marginBottom:8}}/>
            </div>
            <button className={`btn-save ${editedJogo?"btn-save-active":""}`} disabled={!editedJogo} onClick={async()=>{
              // Mudar a data com respostas já dadas: pergunta o que fazer com
              // elas. Sem isto, os confirmados da semana sem jogo passavam
              // para o jogo seguinte e o fecho automático contava-os, com
              // dívida (25/11: 4 confirmados numa semana sem jogo).
              const responderam=confirmed.length+waiting.length+naoVao.length;
              if(editDate&&editDate!==gameInfo.date&&responderam>0){
                const partes=[confirmed.length&&`${confirmed.length} ${confirmed.length===1?"confirmado":"confirmados"}`,waiting.length&&`${waiting.length} em espera`,naoVao.length&&`${naoVao.length} ${naoVao.length===1?"disse":"disseram"} que não ${naoVao.length===1?"vai":"vão"}`].filter(Boolean).join(", ");
                const escolha=await askChoice(`Mudaste o jogo para ${formatDisplayDate(editDate)}. Já há ${partes}. O que fazemos às respostas?`,[
                  {label:"🔄 Recomeçar a lista",value:"recomecar",neutral:true},
                  {label:"Manter as respostas",value:"manter",neutral:true},
                ]);
                if(!escolha) return;
                if(escolha==="recomecar") await onReiniciarLista(editDate);
              }
              onUpdateGameInfo({location:editLoc,date:editDate,time:editTime,cost_per_player:Number(editCost)});
              if(groupId||currentUser?.group_id){
                const{error}=await supabase.from("groups").update({rent_per_game:Number(editRent)||0}).eq("id",groupId||currentUser.group_id);
                if(error){ showToast("Não foi possível guardar. Tenta outra vez.","err"); return; }
              }
              setEditedJogo(false);}}>
              <Icon name="check" size={13}/> {editedJogo?"GUARDAR":"TUDO GUARDADO"}
            </button>
          </ExpandableSection>
          <ExpandableSection icon="🎽" title="Formato e equipas" subtitle="Tipo de jogo, máximo de jogadores e equipas">
            <label className="field-label">⚽ Tipo de jogo</label>
            <div style={{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap"}}>
              {Object.entries(SPORT_CONFIG).map(([key,c])=>(
                <button key={key} onClick={()=>{setEditSportType(key);setEditMaxPlayers(c.defaultMaxPlayers);setEditedFormato(true);}} style={{flex:"1 1 40%",padding:"10px",borderRadius:10,border:`2px solid ${editSportType===key?"#ffffff":"#262626"}`,background:editSportType===key?"#262626":"#141414",color:editSportType===key?"#ffffff":"#aab3a3",fontWeight:800,fontSize:13,cursor:"pointer"}}>{c.label}</button>
              ))}
            </div>
            <label className="field-label">👥 Máximo de jogadores</label>
            <div style={{display:"flex",gap:8,marginBottom:8,flexWrap:"wrap"}}>
              {(({futsal:[10,11,12,13,14,15],futebol5:[8,9,10,11,12],futebol7:[12,13,14,15,16,18,20]})[editSportType]||[16,18,20,22,24,26,28,30,32]).map(n=>(
                <button key={n} onClick={()=>{setEditMaxPlayers(n);setEditedFormato(true);}} style={{flex:"1 1 auto",minWidth:44,padding:"11px 8px",borderRadius:10,border:`1px solid ${(editMaxPlayers||12)===n?"#ffffff":"#262626"}`,background:(editMaxPlayers||12)===n?"#262626":"#141414",color:(editMaxPlayers||12)===n?"#ffffff":"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer"}}>
                  {n}
                </button>
              ))}
            </div>
            <label className="field-label">⏳ Convidados em lista de espera até…</label>
            <p style={{fontSize:11,color:"#aab3a3",marginBottom:8}}>Os convidados ficam em espera até X horas antes do jogo. Nessa altura entram, por ordem de chegada, nas vagas que os jogadores do grupo não ocuparam. Os jogadores têm sempre prioridade.</p>
            <div style={{display:"flex",gap:8,marginBottom:6,flexWrap:"wrap"}}>
              {[{h:6,l:"6h"},{h:12,l:"12h"},{h:24,l:"24h"},{h:48,l:"48h"},{h:1000,l:"Sem espera"}].map(({h,l})=>(
                <button key={l} onClick={()=>{setEditGuestHours(h);setEditedFormato(true);}} style={{flex:"1 1 auto",minWidth:44,padding:"11px 8px",borderRadius:10,border:`1px solid ${Number(editGuestHours)===h?"#ffffff":"#262626"}`,background:Number(editGuestHours)===h?"#262626":"#141414",color:Number(editGuestHours)===h?"#ffffff":"#aab3a3",fontWeight:700,fontSize:13,cursor:"pointer"}}>{l}</button>
              ))}
            </div>
            <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:12}}>
              <input className="text-input" type="number" min="0" max="1000" step="0.5" style={{maxWidth:110}} value={editGuestHours} onChange={e=>{setEditGuestHours(e.target.value);setEditedFormato(true);}}/>
              <span style={{fontSize:12,color:"#aab3a3"}}>{Number(editGuestHours)>=500?"horas · convidados entram logo se houver vaga":"horas antes do jogo"}</span>
            </div>
            <label className="field-label">🔒 Entrada no grupo</label>
            <p style={{fontSize:11,color:"#aab3a3",marginBottom:8}}>{editFechado?"Quem recebe o link pede para entrar e tu aceitas ou recusas.":"Quem recebe o link entra logo. Recebes um aviso sempre que alguém entra."}</p>
            <div style={{display:"flex",gap:8,marginBottom:12}}>
              {[{v:false,l:"Aberto"},{v:true,l:"Fechado"}].map(({v,l})=>(
                <button key={l} onClick={()=>{setEditFechado(v);setEditedFormato(true);}} style={{flex:1,padding:"10px",borderRadius:10,border:`2px solid ${editFechado===v?"#ffffff":"#262626"}`,background:editFechado===v?"#262626":"#141414",color:editFechado===v?"#ffffff":"#aab3a3",fontWeight:800,fontSize:13,cursor:"pointer"}}>{l}</button>
              ))}
            </div>
            <label className="field-label">👥 Número de equipas</label>
            <p style={{fontSize:11,color:"#aab3a3",marginBottom:8}}>{editNumEquipas===2?"Sempre 2 equipas, sejam quantos forem.":editNumEquipas===3?"Sempre 3 equipas (A, B e C).":`Automático: 2 equipas até ${sportConfig(editSportType).threeTeamsFrom-1} jogadores, 3 a partir de ${sportConfig(editSportType).threeTeamsFrom}.`}</p>
            <div style={{display:"flex",gap:8,marginBottom:12}}>
              {[{v:null,l:"Automático"},{v:2,l:"Sempre 2"},{v:3,l:"Sempre 3"}].map(({v,l})=>(
                <button key={l} onClick={()=>{setEditNumEquipas(v);setEditedFormato(true);}} style={{flex:1,padding:"10px",borderRadius:10,border:`2px solid ${editNumEquipas===v?"#ffffff":"#262626"}`,background:editNumEquipas===v?"#262626":"#141414",color:editNumEquipas===v?"#ffffff":"#aab3a3",fontWeight:800,fontSize:13,cursor:"pointer"}}>{l}</button>
              ))}
            </div>
            <label className="field-label">🎲 Recolocação automática de equipas</label>
            <p style={{fontSize:11,color:"#aab3a3",marginBottom:8}}>Quando ligado, as equipas reorganizam-se sozinhas sempre que alguém confirma/cancela presença. Desliga se preferires ajustar as equipas só à mão.</p>
            <div style={{display:"flex",gap:8,marginBottom:12}}>
              {[{v:true,l:"Ligado"},{v:false,l:"Desligado"}].map(({v,l})=>(
                <button key={l} onClick={()=>{setEditAutoReassign(v);setEditedFormato(true);}} style={{flex:1,padding:"10px",borderRadius:10,border:`2px solid ${editAutoReassign===v?"#ffffff":"#262626"}`,background:editAutoReassign===v?"#262626":"#141414",color:editAutoReassign===v?"#ffffff":"#aab3a3",fontWeight:800,fontSize:13,cursor:"pointer"}}>{l}</button>
              ))}
            </div>
            <label className="field-label">🎨 Nomes e cores das equipas</label>
            <p style={{fontSize:11,color:"#aab3a3",marginBottom:8}}>Para não ficar sempre "Equipa A/B/C" — o nome e a cor ficam fixos neste grupo, mesmo que os jogadores mudem de jogo para jogo.</p>
            {["A","B","C"].map((letter,i)=>{
              const cfg=editTeamConfig[letter]||{};
              const currentColor=cfg.color||TEAM_COLOR_PRESETS[i].hex;
              return (
                <div key={letter} style={{marginBottom:10}}>
                  <label className="field-label">Equipa {letter}</label>
                  <input className="text-input" style={{marginBottom:6}} placeholder={`Equipa ${letter}`} value={cfg.name||""} onChange={e=>{setEditTeamConfig(prev=>({...prev,[letter]:{...prev[letter],name:e.target.value}}));setEditedFormato(true);}}/>
                  <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
                    {TEAM_COLOR_PRESETS.map(preset=>(
                      <button key={preset.hex} onClick={()=>{setEditTeamConfig(prev=>({...prev,[letter]:{...prev[letter],color:preset.hex}}));setEditedFormato(true);}} style={{width:28,height:28,padding:0,borderRadius:"50%",background:preset.hex,border:currentColor===preset.hex?"3px solid white":"1px solid #262626",cursor:"pointer"}}/>
                    ))}
                  </div>
                </div>
              );
            })}
            <button className={`btn-save ${editedFormato?"btn-save-active":""}`} disabled={!editedFormato} onClick={async()=>{
              if(groupId||currentUser?.group_id){
                const{error}=await supabase.from("groups").update({max_players:editMaxPlayers||12,guest_release_minutes:Math.round(Math.min(1000,Math.max(0,Number(editGuestHours)||0))*60),sport_type:editSportType,auto_reassign_teams:editAutoReassign,team_config:editTeamConfig,aprovar_entradas:editFechado,num_equipas:editNumEquipas}).eq("id",groupId||currentUser.group_id);
                if(error){ showToast("Não foi possível guardar. Tenta outra vez.","err"); return; }
                EQUIPAS_FIXAS=editNumEquipas;
                // Subir o limite abre lugares: quem estava em espera passa a
                // entrar (por ordem de chegada). Sem isto ficava preso na fila
                // com vaga livre até alguém sair.
                const{data:entraram}=await supabase.rpc("promote_waitlist",{p_group_id:groupId||currentUser.group_id});
                if(entraram?.length) showToast(`${entraram.map(p=>p.player_name).join(", ")} ${entraram.length>1?"entraram":"entrou"} da lista de espera 🎉`);
              }
              setEditedFormato(false);}}>
              <Icon name="check" size={13}/> {editedFormato?"GUARDAR":"TUDO GUARDADO"}
            </button>
          </ExpandableSection>
          <ExpandableSection icon="👤" title="Adicionar Membro" subtitle="Criar conta para um jogador">
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              <label className="field-label">Nome</label>
              <input className="text-input" placeholder="Nome..." value={newName} onChange={e=>setNewName(e.target.value)}/>
              <label className="field-label">Utilizador</label>
              <input className="text-input" placeholder="Utilizador..." value={newUsername} onChange={e=>setNewUsername(normalizeUsername(e.target.value))} autoCapitalize="none"/>
              <label className="field-label">Telemóvel (opcional)</label>
              <input className="text-input" placeholder="Telemóvel (opcional)..." value={newPhone} onChange={e=>setNewPhone(e.target.value)}/>
              <label className="field-label">Password inicial</label>
              <input className="text-input" placeholder="Password inicial..." value={newPass} onChange={e=>setNewPass(e.target.value)}/>
              <button className="btn-primary" onClick={()=>{onAddPlayer(newName,newUsername,newPass,newPhone);setNewName("");setNewUsername("");setNewPass("");setNewPhone("");}}><Icon name="plus" size={14}/> Adicionar membro</button>
            </div>
            <p style={{fontSize:11,color:"#aab3a3",marginTop:8}}>💡 O jogador pode entrar com o utilizador OU o telemóvel.</p>
          </ExpandableSection>
          <ExpandableSection icon="🔔" title="Notificações" subtitle="Enviar notificações ao grupo">
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              <button className="btn-primary" style={{justifyContent:"center",background:"rgba(8,145,178,0.15)",color:"#0891b2",border:"1px solid rgba(8,145,178,0.4)"}} onClick={async()=>{const ok=await onSendPush("⚽ Novo jogo disponível!",`Novo jogo marcado para ${gameInfo.date} às ${gameInfo.time}. Confirma presença!`);showToast(ok?"Notificação enviada ✓":"Não foi possível enviar a notificação",ok?"ok":"err");}}>⚽ Novo jogo disponível</button>
              <button className="btn-primary" style={{justifyContent:"center",background:"rgba(234,88,12,0.15)",color:"#ea580c",border:"1px solid rgba(234,88,12,0.4)"}} onClick={async()=>{
                /* Só a quem falta responder. Ia para o grupo inteiro, o que
                   acordava quem já tinha confirmado e — agora que dizer "não
                   vou" é possível — também quem já tinha dito que não ia.
                   Lista vazia não serve: a função do servidor entende isso
                   como "manda ao grupo todo", que é precisamente o contrário. */
                const alvos=notYet.map(p=>p.id);
                if(alvos.length===0){showToast("Já responderam todos ✓");return;}
                const ok=await onSendPush("⏰ Lembrete de presença!",`Ainda não respondeste ao jogo de ${formatDisplayDate(gameInfo.date)} às ${gameInfo.time}. Vais?`,alvos);
                showToast(ok?`Lembrete enviado a ${alvos.length} ${alvos.length===1?"pessoa":"pessoas"} ✓`:"Não foi possível enviar a notificação",ok?"ok":"err");
              }}>⏰ Lembrete — Marcar presença{notYet.length>0?` (${notYet.length})`:""}</button>
              <button className="btn-primary" style={{justifyContent:"center",background:"rgba(220,38,38,0.15)",color:"#f87171",border:"1px solid rgba(220,38,38,0.4)"}} onClick={async()=>{
                /* Mesmo problema: o aviso de pagamento ia a toda a gente,
                   incluindo quem já tinha pago e quem nem sequer vai jogar. */
                const devedores=confirmed.filter(p=>!p.is_guest&&!p.paid).map(p=>p.id);
                if(devedores.length===0){showToast("Já pagaram todos ✓");return;}
                const ok=await onSendPush("💸 Aviso de pagamento!",`Não te esqueças de pagar os ${gameInfo.cost_per_player||3}€!`,devedores);
                showToast(ok?`Aviso enviado a ${devedores.length} ${devedores.length===1?"pessoa":"pessoas"} ✓`:"Não foi possível enviar a notificação",ok?"ok":"err");
              }}>💸 Lembrete — Pagamento{(()=>{const n=confirmed.filter(p=>!p.is_guest&&!p.paid).length;return n>0?` (${n})`:"";})()}</button>
              <button className="btn-primary" style={{justifyContent:"center",background:"rgba(124,58,237,0.15)",color:"#c4b5fd",border:"1px solid rgba(124,58,237,0.4)"}} onClick={async()=>{const ok=await onSendPush("🏆 MVP aberto para votação!","Entra na app e vota no MVP da semana!",mvpAudienceIds(gameInfo,confirmed,lastClosedGame));showToast(ok?"Notificação enviada ✓":"Não foi possível enviar a notificação",ok?"ok":"err");}}>🏆 MVP aberto para votação</button>
            </div>
          </ExpandableSection>
          <ExpandableSection icon="💳" title="Pagamentos" subtitle="Configurar MBWay para receber pagamentos">
            <label className="field-label">📱 Número MBWay do tesoureiro</label>
            <input className="text-input" type="tel" value={mbwayNumber} onChange={e=>setMbwayNumber(e.target.value.replace(/[^0-9\s+]/g,""))} placeholder="9XX XXX XXX" style={{marginBottom:8}}/>
            <button className={`btn-save ${mbwayNumber?"btn-save-active":""}`} onClick={async()=>{
              const{error}=await supabase.from("groups").update({mbway_number:mbwayNumber.trim()||null}).eq("id",groupId||currentUser.group_id);
              if(error){ showToast("Não foi possível guardar o número. Tenta outra vez.","err"); return; }
              setMbwaySaved(true); setTimeout(()=>setMbwaySaved(false),2000);
              showToast("Número MBWay guardado ✓");
            }}>
              <Icon name="check" size={13}/> {mbwaySaved?"GUARDADO ✓":"GUARDAR"}
            </button>
          </ExpandableSection>
          {/* As despesas e o reiniciar do mealheiro passaram para Finanças. */}
          <ExpandableSection icon="🏁" title="Época" subtitle="Terminar a época e guardar os prémios">
            <TerminarEpocaButton groupId={groupId} showToast={showToast} reloadAll={()=>window.location.reload()}/>
          </ExpandableSection>
        </>}

        <div style={{height:70}}/>
      </div>
      <BottomNav view={view==="financas"?"financas":"admin"} setView={v=>{ if(v==="admin"){setAdminTab("jogo");setView("admin");} else setView(v); }} isAdmin={true} hasDebts={debts.length>0} unreadChat={false} adminAlert={pendingCount>0||pwResetCount>0} showToast={showToast}/>
    </div>
  );
}


// ── MEUS GRUPOS VIEW ─────────────────────────────────────────────────────────
function MeusGruposView({groups=[], onSelect, onLogout, onCriarGrupo, onEntrarCodigo, currentUser, onLeave, onDelete}) {
  const [loading, setLoading] = useState(null);
  return (
    <div style={{background:"#0a0b08",minHeight:"100vh",display:"flex",flexDirection:"column"}}>
      {/* Header */}
      <div style={{background:"#141414",padding:"20px 20px 16px",borderBottom:"1px solid #262626",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <div>
          <div style={{fontSize:10,fontWeight:700,color:"#98a290",letterSpacing:2,marginBottom:4}}>BEM-VINDO DE VOLTA</div>
          <div style={{fontSize:20,fontWeight:800,color:"white"}}>{currentUser?.name}</div>
        </div>
        <button onClick={onLogout} style={{background:"transparent",border:"none",color:"#aab3a3",cursor:"pointer",display:"flex",alignItems:"center",gap:6,fontSize:12,fontWeight:600}}>
          <Icon name="logout" size={14}/> Sair
        </button>
      </div>

      <div style={{flex:1,padding:"20px",maxWidth:440,margin:"0 auto",width:"100%",boxSizing:"border-box"}}>
        {/* Logo */}
        <div style={{textAlign:"center",marginBottom:24}}>
          <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"#d4af37",letterSpacing:3}}>🏟️ OS MEUS GRUPOS</div>
        </div>

        {/* Lista de grupos */}
        <div style={{display:"flex",flexDirection:"column",gap:10,marginBottom:16}}>
          {groups.map((pg,i)=>{
            const group=pg.groups||{id:pg.group_id,name:"Grupo "+pg.group_id,location:"",time:""};
            return (
              <GroupCard key={i} pg={pg} group={group} loading={loading} onSelect={onSelect} setLoading={setLoading} onLeave={onLeave} onDelete={onDelete}/>
            );
          })}
        </div>

        {/* Ações */}
        <div style={{display:"flex",flexDirection:"column",gap:8}}>
          <button onClick={onEntrarCodigo} style={{width:"100%",background:"#141414",border:"1px solid #262626",borderRadius:14,padding:"14px 16px",cursor:"pointer",display:"flex",alignItems:"center",gap:12,textAlign:"left"}}>
            <div style={{width:36,height:36,background:"rgba(255,255,255,0.05)",borderRadius:10,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
              <Icon name="key" size={18}/>
            </div>
            <div>
              <div style={{color:"white",fontSize:14,fontWeight:700}}>Entrar com código</div>
              <div style={{color:"#98a290",fontSize:12}}>Tens um código de convite</div>
            </div>
          </button>
          <button onClick={onCriarGrupo} style={{width:"100%",background:"transparent",border:"1px dashed #262626",borderRadius:14,padding:"14px 16px",cursor:"pointer",display:"flex",alignItems:"center",gap:12,textAlign:"left"}}>
            <div style={{width:36,height:36,background:"rgba(212,175,55,0.05)",borderRadius:10,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
              <Icon name="plus" size={18}/>
            </div>
            <div>
              <div style={{color:"#aab3a3",fontSize:14,fontWeight:700}}>Criar grupo</div>
              <div style={{color:"#98a290",fontSize:12}}>Sou o organizador</div>
            </div>
          </button>
        </div>
      </div>
    </div>
  );
}

// ── HISTORICO CARD ────────────────────────────────────────────────────────────
function HistoricoCard({h, groupId, sportType="futsal", showToast, reloadAll, gameInfo, piggybank=0, isAdmin=false, teamConfig={}}) {
  const [open, setOpen] = useState(false);
  const [jogadores, setJogadores] = useState([]);
  const [loadingJogadores, setLoadingJogadores] = useState(false);

  const loadJogadores = async() => {
    if(jogadores.length>0){ setOpen(v=>!v); return; }
    setLoadingJogadores(true);
    const{data}=await supabase.from("game_attendance").select("id,player_name,team,gr").eq("game_date",h.date).eq("group_id",groupId).order("player_name");
    const conv=(Array.isArray(h.convidados)?h.convidados:[]).map(c=>({player_name:c.nome,convidado:true,team:c.equipa||null}));
    setJogadores([...(data||[]),...conv]);
    setLoadingJogadores(false);
    setOpen(true);
  };

  const d=new Date(h.date);
  const dia=d.toLocaleDateString("pt-PT",{weekday:"long"});
  const data=d.toLocaleDateString("pt-PT",{day:"numeric",month:"short"}).replace(".","");
  const nConv=Array.isArray(h.convidados)?h.convidados.length:0;
  const [ga,gb]=(h.resultado||"").split("-").map(x=>x?.trim());
  const temResultado=ga!==undefined&&gb!==undefined&&ga!==""&&gb!=="";
  const lado=(t)=>{
    const ganhou=h.winner_team===t, perdeu=h.winner_team&&h.winner_team!==t;
    return <div style={{flex:1,textAlign:t==="A"?"left":"right",opacity:perdeu?.55:1}}>
      <div style={{fontSize:10,fontWeight:800,letterSpacing:1.2,color:ganhou?"#d4af37":"#98a290"}}>{ganhou?"VENCEDOR":" "}</div>
      <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:22,letterSpacing:.5,color:"white",lineHeight:1.1}}>{teamLabel(teamConfig,t)}</div>
    </div>;
  };
  const coluna=(t)=>{
    // Como no futebol a sério: o guarda-redes à cabeça, com as luvas.
    const ls=jogadores.filter(j=>(j.team||null)===t).sort((a,b)=>(b.gr?1:0)-(a.gr?1:0)); if(!ls.length) return null;
    const trocarGR=async(j)=>{ if(!isAdmin||!j.id) return; const gr=!j.gr; setJogadores(js=>js.map(x=>x===j?{...x,gr}:x)); const{error}=await supabase.from("game_attendance").update({gr}).eq("id",j.id); if(error){ showToast?.("Não foi possível guardar","err"); setJogadores(js=>js.map(x=>x.id===j.id?{...x,gr:!gr}:x)); } };
    return <div style={{flex:1,minWidth:0}}>
      <div style={{fontSize:10,fontWeight:800,letterSpacing:1.2,color:h.winner_team===t?"#d4af37":"#98a290",marginBottom:6}}>{t?teamLabel(teamConfig,t).toUpperCase():"SEM EQUIPA"}{h.winner_team===t?" · 🏆":""}</div>
      {ls.map((j,i)=><div key={i} onClick={()=>trocarGR(j)} style={{fontSize:13,color:"#e9eadf",padding:"5px 0",borderBottom:"1px solid #1f2319",display:"flex",alignItems:"center",gap:6,overflow:"hidden",cursor:isAdmin&&j.id?"pointer":"default"}}>
        {j.gr&&<span title="Guarda-redes" style={{fontSize:13}}>🧤</span>}
        <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{j.player_name}</span>
        {j.player_name===h.mvp_name&&<span style={{fontSize:11}}>⭐</span>}
        {j.convidado&&<span style={{fontSize:9,fontWeight:800,color:"#98a290",border:"1px solid #2e3324",borderRadius:6,padding:"1px 5px",flexShrink:0}}>CONV.</span>}
      </div>)}
    </div>;
  };

  return (
    <div style={{background:"linear-gradient(180deg,#171a13 0%,#121410 100%)",border:"1px solid #262a1f",borderRadius:16,marginBottom:10,overflow:"hidden"}}>
      <div style={{padding:"12px 16px 14px"}}>
        {/* Data e tesoureiro */}
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
          <div style={{fontSize:11,fontWeight:800,letterSpacing:1.2,color:"#98a290",textTransform:"uppercase"}}>{dia} · {data}</div>
          {h.treasurer_name&&<span style={{color:"#d4af37",fontSize:11,fontWeight:700}}>💰 {h.treasurer_name}</span>}
        </div>

        {/* Marcador */}
        {h.winner_team||temResultado?(
          <div style={{display:"flex",alignItems:"center",gap:10,background:"#0d0f0a",border:"1px solid #22261b",borderRadius:12,padding:"10px 14px"}}>
            {lado("A")}
            <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:temResultado?34:20,color:"white",letterSpacing:1,fontVariantNumeric:"tabular-nums",whiteSpace:"nowrap"}}>
              {temResultado?<>{ga}<span style={{color:"#4a5040",margin:"0 6px"}}>–</span>{gb}</>:<span style={{color:"#4a5040"}}>VS</span>}
            </div>
            {lado("B")}
          </div>
        ):h.players_count>=sportConfig(sportType).teamSize*2?(
          isAdmin?<div style={{display:"flex",gap:6,alignItems:"center",flexWrap:"wrap"}}>
            <span style={{fontSize:12,color:"#aab3a3"}}>Quem ganhou?</span>
            {["A","B","C"].slice(0,numTeamsFor(h.players_count,sportType)).map(t=>(
              <button key={t} onClick={async()=>{
                await supabase.from("game_history").update({winner_team:t}).eq("id",h.id);
                showToast(`${teamLabel(teamConfig,t)} registada ✓`,"ok",{label:"Anular",fn:async()=>{ await supabase.from("game_history").update({winner_team:null}).eq("id",h.id); reloadAll(); }});
                reloadAll();
              }} style={{padding:"8px 12px",minHeight:36,borderRadius:8,border:"1px solid #2e3324",background:"#141414",color:"#ffffff",fontSize:12,fontWeight:700,cursor:"pointer"}}>
                {teamLabel(teamConfig,t)}
              </button>
            ))}
          </div>:<div style={{fontSize:12,color:"#98a290"}}>Vencedor por registar</div>
        ):null}

        {/* MVP e números */}
        <div style={{display:"flex",alignItems:"center",gap:10,marginTop:12}}>
          {h.mvp_name?<div style={{flex:1,display:"flex",alignItems:"center",gap:10,minWidth:0}}>
            <div style={{width:34,height:34,borderRadius:"50%",background:"linear-gradient(135deg,#f3d27a,#b8901f)",color:"#1a1408",display:"flex",alignItems:"center",justifyContent:"center",fontWeight:900,fontSize:15,flexShrink:0,boxShadow:"0 0 0 2px rgba(212,175,55,.25)"}}>{h.mvp_name[0]}</div>
            <div style={{minWidth:0}}>
              <div style={{fontSize:10,fontWeight:800,letterSpacing:1.2,color:"#d4af37"}}>⭐ MVP</div>
              <div style={{fontSize:14,fontWeight:800,color:"white",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{h.mvp_name}</div>
            </div>
          </div>:<div style={{flex:1,fontSize:12,color:"#98a290"}}>{h.mvp_finalized?"Sem MVP":"Votação do MVP a decorrer"}</div>}
          <div style={{textAlign:"right"}}>
            <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:24,color:"#4ade80",lineHeight:1}}>{h.players_count}</div>
            <div style={{fontSize:10,color:"#98a290",fontWeight:700}}>{nConv?`JOGADORES · ${nConv} CONV.`:"JOGADORES"}</div>
          </div>
        </div>

        {h.winner_team&&isAdmin&&(
          <button onClick={async()=>{ if(!(await askConfirm(`Retirar ${teamLabel(teamConfig,h.winner_team)} como vencedora deste jogo?`,{confirmLabel:"Retirar"}))) return; const{error}=await supabase.from("game_history").update({winner_team:null}).eq("id",h.id); if(error){ showToast("Não foi possível corrigir","err"); return; } reloadAll(); }} style={{background:"none",border:"none",padding:"8px 0 0",fontSize:11,color:"#98a290",textDecoration:"underline",cursor:"pointer"}}>↩ Corrigir vencedor</button>
        )}

        {h.players_count>0&&<button onClick={loadJogadores} style={{width:"100%",marginTop:12,background:"rgba(255,255,255,0.03)",border:"1px solid #262a1f",borderRadius:10,padding:"9px",cursor:"pointer",fontSize:12,color:"#cfd3c4",fontWeight:700}}>
          {loadingJogadores?"A carregar...":open?"Ocultar equipas":"Ver equipas"}
        </button>}
      </div>

      {open&&jogadores.length>0&&(
        <div style={{borderTop:"1px solid #22261b",padding:"12px 16px",background:"#0f110c"}}>
          {jogadores.some(j=>j.team==="A"||j.team==="B")
            ?<><div style={{display:"flex",gap:16}}>{coluna("A")}{coluna("B")}</div>{isAdmin&&<div style={{fontSize:11,color:"#6f7766",marginTop:8}}>Toca num nome para marcar ou tirar o guarda-redes 🧤</div>}{jogadores.some(j=>!j.team)&&<div style={{marginTop:12}}>{coluna(null)}</div>}</>
            :<div style={{display:"flex",flexWrap:"wrap",gap:6}}>{jogadores.map((j,i)=><span key={i} style={{background:"#1a2e1a",border:"1px solid #262626",borderRadius:20,padding:"4px 10px",fontSize:12,color:"#4ade80",fontWeight:600}}>{j.player_name}{j.convidado?" (conv.)":""}</span>)}</div>}
        </div>
      )}
      {h.players_count>0&&<div style={{padding:"0 16px 14px"}}><PartilharResumoButton historyGame={h} gameInfo={gameInfo} effectiveDate={h.date} piggybank={piggybank} isAdmin={isAdmin} teamConfig={teamConfig}/></div>}
    </div>
  );
}

// ── EXPANDABLE SECTION ───────────────────────────────────────────────────────
function ExpandableSection({icon, title, subtitle, children}) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{marginBottom:8}}>
      <button onClick={()=>setOpen(v=>!v)} style={{width:"100%",background:"#141414",border:"1px solid #262626",borderRadius:open?"14px 14px 0 0":14,padding:"12px 14px",cursor:"pointer",display:"flex",alignItems:"center",gap:12,textAlign:"left",boxShadow:"0 2px 8px rgba(0,0,0,0.45)"}}>
        <div style={{width:36,height:36,background:"rgba(255,255,255,0.05)",borderRadius:10,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,fontSize:18}}>{icon}</div>
        <div style={{flex:1}}>
          <div style={{color:"white",fontSize:13,fontWeight:700}}>{title}</div>
          <div style={{color:"#98a290",fontSize:11}}>{subtitle}</div>
        </div>
        <span style={{color:"#98a290",fontSize:12}}>{open?"▲":"▼"}</span>
      </button>
      {open&&<div style={{background:"#0f0f0f",border:"1px solid #262626",borderTop:"none",borderRadius:"0 0 14px 14px",padding:"14px"}}>{children}</div>}
    </div>
  );
}

// ── PEDIDOS DE ENTRADA (aprovação do admin) ────────────────────────────────────
function PendingRequestsPanel({groupId, showToast}) {
  const [requests, setRequests] = useState([]);
  const [busyId, setBusyId] = useState(null);
  const [confirmRejectId, setConfirmRejectId] = useState(null);

  const load = useCallback(async()=>{
    if(!groupId) return;
    const{data:pg}=await supabase.from("player_groups").select("player_id").eq("group_id",groupId).eq("membership_status","pending");
    if(!pg||pg.length===0){ setRequests([]); return; }
    const ids=pg.map(x=>x.player_id);
    const{data:playersData}=await supabase.from("players").select("id,name,username,phone,avatar_color").in("id",ids);
    setRequests(pg.map(x=>({player_id:x.player_id, players:playersData?.find(p=>p.id===x.player_id)||null})));
  },[groupId]);

  useEffect(()=>{ load(); },[load]);
  useEffect(()=>{
    const ch=supabase.channel("pg_requests_ch").on("postgres_changes",{event:"*",schema:"public",table:"player_groups"},()=>load()).subscribe();
    return()=>supabase.removeChannel(ch);
  },[load]);

  const respond = async(playerId, approve)=>{
    setBusyId(playerId);
    const newStatus = approve?"active":"rejected";
    const{error}=await supabase.from("player_groups").update({membership_status:newStatus}).eq("player_id",playerId).eq("group_id",groupId);
    if(error){ showToast("Erro ao processar pedido","err"); setBusyId(null); return; }
    if(approve){
      const{data:pl}=await supabase.from("players").select("group_id").eq("id",playerId).maybeSingle();
      if(!pl?.group_id) await supabase.from("players").update({group_id:groupId}).eq("id",playerId);
    }
    supabase.functions.invoke("notify-membership",{body:{action:approve?"approved":"rejected", group_id:groupId, target_player_id:playerId}});
    showToast(approve?"Pedido aceite ✓":"Pedido recusado");
    setBusyId(null);
    setConfirmRejectId(null);
    load();
  };

  if(requests.length===0) return null;

  return (
    <div style={{background:"#141414",border:"2px solid #262626",borderRadius:14,padding:"14px 16px",marginBottom:14}}>
      <div style={{color:"white",fontWeight:800,fontSize:13,marginBottom:10,display:"flex",alignItems:"center",gap:6}}>🔔 {requests.length} pedido{requests.length>1?"s":""} de entrada</div>
      <div style={{display:"flex",flexDirection:"column",gap:8}}>
        {requests.map(r=>(
          <div key={r.player_id} style={{background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"10px 12px",display:"flex",alignItems:"center",gap:10}}>
            <Avatar player={r.players} size={34}/>
            <div style={{flex:1,minWidth:0}}>
              <div style={{color:"white",fontWeight:700,fontSize:13}}>{r.players?.name}</div>
              <div style={{color:"#aab3a3",fontSize:10.5}}>@{r.players?.username}{r.players?.phone?` · ${r.players.phone}`:""}</div>
            </div>
            {confirmRejectId===r.player_id ? (
              <>
                <span style={{color:"#f87171",fontSize:10.5,fontWeight:700}}>Recusar?</span>
                <button onClick={()=>respond(r.player_id,false)} disabled={busyId===r.player_id} style={{background:"#dc2626",border:"1px solid #dc2626",borderRadius:8,padding:"7px 10px",color:"white",fontWeight:700,fontSize:11,cursor:"pointer"}}>Sim</button>
                <button onClick={()=>setConfirmRejectId(null)} disabled={busyId===r.player_id} style={{background:"transparent",border:"1px solid #262626",borderRadius:8,padding:"7px 10px",color:"#aab3a3",fontWeight:700,fontSize:11,cursor:"pointer"}}>Não</button>
              </>
            ) : (
              <>
                <button onClick={()=>respond(r.player_id,true)} disabled={busyId===r.player_id} style={{background:"rgba(30,168,81,0.15)",border:"1px solid #1ea851",borderRadius:8,padding:"7px 10px",color:"#4ade80",fontWeight:700,fontSize:11,cursor:"pointer"}}>✓</button>
                <button onClick={()=>setConfirmRejectId(r.player_id)} disabled={busyId===r.player_id} style={{background:"rgba(239,68,68,0.12)",border:"1px solid #dc2626",borderRadius:8,padding:"7px 10px",color:"#f87171",fontWeight:700,fontSize:11,cursor:"pointer"}}>✕</button>
              </>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── PEDIDOS DE NOVA PASSWORD ───────────────────────────────────────────────────
function PasswordResetRequestsPanel({adminId, showToast}) {
  const [requests, setRequests] = useState([]);
  const [openId, setOpenId] = useState(null);
  const [newPass, setNewPass] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [definida, setDefinida] = useState(null);

  const load = useCallback(async()=>{
    const{data}=await supabase.from("password_reset_requests").select("id,player_id,player_name,created_at").eq("status","pending").order("created_at");
    setRequests(data||[]);
  },[]);

  useEffect(()=>{ load(); },[load]);
  useEffect(()=>{
    const ch=supabase.channel("pw_reset_requests_ch").on("postgres_changes",{event:"*",schema:"public",table:"password_reset_requests"},()=>load()).subscribe();
    return()=>supabase.removeChannel(ch);
  },[load]);

  const resolve = async(req)=>{
    const limpa=limparPassword(newPass);
    if(limpa.length<4){ showToast("A password tem de ter pelo menos 4 caracteres","err"); return; }
    setBusyId(req.id);
    const hashed=await hashPassword(limpa);
    const{error}=await supabase.from("players").update({password:hashed}).eq("id",req.player_id);
    if(error){ showToast("Erro ao definir a password","err"); setBusyId(null); return; }
    await supabase.from("password_reset_requests").update({status:"done",resolved_at:new Date().toISOString(),resolved_by:adminId}).eq("id",req.id);
    // Guardamos o que ficou MESMO gravado para o admin copiar. O pedido sai da
    // lista assim que for marcado como resolvido, por isso o nome tem de vir
    // com ele.
    setDefinida({nome:req.player_name, valor:limpa});
    setOpenId(null); setNewPass(""); setBusyId(null);
    load();
  };

  // Não basta haver pedidos: depois de resolver o último a lista fica vazia, e
  // sem esta condição o painel desaparecia a levar consigo a password que o
  // admin ainda tem de copiar.
  if(requests.length===0 && !definida) return null;

  return (
    <div style={{background:"#141414",border:"2px solid #262626",borderRadius:14,padding:"14px 16px",marginBottom:14}}>
      {definida && <PasswordDefinida nome={definida.nome} valor={definida.valor} onFechar={()=>setDefinida(null)} showToast={showToast}/>}
      {requests.length>0 && <div style={{color:"white",fontWeight:800,fontSize:13,margin:definida?"12px 0 10px":"0 0 10px",display:"flex",alignItems:"center",gap:6}}>🔑 {requests.length} pedido{requests.length>1?"s":""} de nova password</div>}
      <div style={{display:"flex",flexDirection:"column",gap:8}}>
        {requests.map(r=>(
          <div key={r.id} style={{background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"10px 12px"}}>
            <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
              <div style={{flex:1,minWidth:100,color:"white",fontWeight:700,fontSize:13}}>{r.player_name}</div>
              {openId!==r.id && <>
                {/* Primeiro o link: assim o próprio escolhe a password e tu
                    nunca a escreves nem a vês. Escrever à mão fica como
                    alternativa, para quem não tem WhatsApp. */}
                <BotaoEnviarLink playerId={r.player_id} nome={r.player_name} showToast={showToast}/>
                <button onClick={()=>{setOpenId(r.id);setNewPass("");}} style={{background:"transparent",border:"1px solid #3a4030",borderRadius:9,padding:"9px 12px",color:"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer",whiteSpace:"nowrap"}}>Escrever eu</button>
              </>}
            </div>
            {openId===r.id && (
              <div style={{display:"flex",gap:6,marginTop:8}}>
                <input className="text-input" style={{flex:1,fontSize:12,padding:"7px 10px"}} placeholder="Nova password..." value={newPass} onChange={e=>setNewPass(e.target.value)} autoFocus/>
                <button className="btn-primary" style={{padding:"7px 10px"}} onClick={()=>resolve(r)} disabled={busyId===r.id}><Icon name="check" size={13}/></button>
                <button className="icon-ghost" onClick={()=>setOpenId(null)}><Icon name="x" size={13}/></button>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

// ── REGISTAR DESPESA ─────────────────────────────────────────────────────────
function RegistarDespesaButton({groupId, showToast, reloadAll}) {
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [desc, setDesc] = useState("");
  const [loading, setLoading] = useState(false);

  const handleRegistar = async() => {
    if(!amount||!desc.trim()){showToast("Preenche o valor e descrição","err");return;}
    setLoading(true);
    try {
      // Inserir como valor negativo no histórico (despesa)
      await supabase.from("game_history").insert({
        date: toDateStr(new Date()),
        players_count: 0,
        collected: -Number(amount),
        winner_team: null,
        mvp_name: null,
        group_id: groupId,
        description: desc.trim()
      });
      showToast(`Despesa de ${amount}€ registada ✓`);
      setOpen(false);
      setAmount("");
      setDesc("");
      setTimeout(()=>reloadAll(), 500);
    } catch(e) {
      showToast("Erro ao registar despesa","err");
    }
    setLoading(false);
  };

  if(!open) return (
    <button onClick={()=>setOpen(true)} style={{width:"100%",background:"rgba(239,68,68,0.1)",border:"2px solid rgba(239,68,68,0.3)",borderRadius:12,padding:"12px 16px",cursor:"pointer",display:"flex",alignItems:"center",gap:10,textAlign:"left",marginBottom:8}}>
      <span style={{fontSize:22}}>🧾</span>
      <div>
        <div style={{color:"#f87171",fontSize:13,fontWeight:800}}>Registar Despesa</div>
        <div style={{color:"#aab3a3",fontSize:11}}>Bola, coletes, campo, etc.</div>
      </div>
    </button>
  );

  return (
    <div style={{background:"rgba(239,68,68,0.1)",border:"2px solid #dc2626",borderRadius:12,padding:14,marginBottom:8}}>
      <div style={{fontSize:13,fontWeight:700,color:"#f87171",marginBottom:10}}>🧾 Registar Despesa</div>
      <label className="field-label">Descrição</label>
      <input className="text-input" value={desc} onChange={e=>setDesc(e.target.value)} placeholder="Ex: Compra de coletes..." style={{marginBottom:8}}/>
      <label className="field-label">Valor (€)</label>
      <input className="text-input" type="number" min="0" step="0.5" value={amount} onChange={e=>setAmount(e.target.value)} placeholder="0" style={{marginBottom:8}}/>
      <div style={{display:"flex",gap:8}}>
        <button onClick={handleRegistar} disabled={loading} style={{flex:1,padding:"10px",background:"#dc2626",border:"none",borderRadius:10,color:"white",fontWeight:800,fontSize:12,cursor:"pointer"}}>
          {loading?"A guardar...":"✓ Confirmar"}
        </button>
        <button onClick={()=>setOpen(false)} style={{flex:1,padding:"10px",background:"#262626",border:"none",borderRadius:10,color:"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer"}}>
          Cancelar
        </button>
      </div>
    </div>
  );
}

// ── REINICIAR MEALHEIRO ──────────────────────────────────────────────────────
function ReiniciarMealheiroButton({groupId, showToast, reloadAll}) {
  const [confirm, setConfirm] = useState(false);
  const [loading, setLoading] = useState(false);

  const handleReiniciar = async() => {
    setLoading(true);
    try {
      await supabase.from("game_history").delete().eq("group_id", groupId);
      await supabase.from("debts").delete().eq("group_id", groupId);
      await supabase.from("payments").delete().eq("group_id", groupId);
      showToast("Mealheiro reiniciado! 💰");
      setConfirm(false);
      setTimeout(()=>reloadAll(), 500);
    } catch(e) {
      showToast("Erro ao reiniciar: "+e.message, "err");
    }
    setLoading(false);
  };

  if(!confirm) return (
    <button onClick={()=>setConfirm(true)} style={{width:"100%",background:"rgba(8,145,178,0.1)",border:"2px solid rgba(8,145,178,0.4)",borderRadius:12,padding:"12px 16px",cursor:"pointer",display:"flex",alignItems:"center",gap:10,textAlign:"left",marginBottom:8}}>
      <span style={{fontSize:22}}>💰</span>
      <div>
        <div style={{color:"#22d3ee",fontSize:13,fontWeight:800}}>Reiniciar Mealheiro</div>
        <div style={{color:"#aab3a3",fontSize:11}}>Limpa dívidas e histórico financeiro</div>
      </div>
    </button>
  );

  return (
    <div style={{background:"rgba(8,145,178,0.1)",border:"2px solid #0891b2",borderRadius:12,padding:14,marginBottom:8}}>
      <div style={{fontSize:13,fontWeight:700,color:"#22d3ee",marginBottom:8}}>💰 Reiniciar Mealheiro</div>
      <div style={{fontSize:11,color:"#aab3a3",marginBottom:12}}>
        Isto vai limpar todas as dívidas e o histórico financeiro. As stats dos jogadores e o histórico de jogos são mantidos.
      </div>
      <div style={{display:"flex",gap:8}}>
        <button onClick={handleReiniciar} disabled={loading} style={{flex:1,padding:"10px",background:"#0891b2",border:"none",borderRadius:10,color:"white",fontWeight:800,fontSize:12,cursor:"pointer"}}>
          {loading?"A reiniciar...":"✓ Confirmar"}
        </button>
        <button onClick={()=>setConfirm(false)} style={{flex:1,padding:"10px",background:"#262626",border:"none",borderRadius:10,color:"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer"}}>
          Cancelar
        </button>
      </div>
    </div>
  );
}

// ── TERMINAR ÉPOCA ───────────────────────────────────────────────────────────
function TerminarEpocaButton({groupId, showToast, reloadAll}) {
  const [confirm, setConfirm] = useState(false);
  const [loading, setLoading] = useState(false);
  const [seasonName, setSeasonName] = useState(()=>String(new Date().getFullYear()));

  const handleTerminar = async() => {
    if(!seasonName.trim()){ showToast("Escreve o nome da época.","err"); return; }
    setLoading(true);
    // Tudo no servidor, de uma vez: guarda as estatísticas de cada jogador na
    // época e marca os jogos como dessa época. Não apaga jogos, presenças,
    // pagamentos, dívidas nem as confirmações do próximo jogo.
    const{data,error}=await supabase.rpc("fechar_epoca",{p_group:groupId,p_season:seasonName.trim()});
    setLoading(false);
    if(error){ showToast("Não foi possível fechar a época: "+(error.message||"erro"),"err"); return; }
    showToast(`Época ${data?.season||seasonName} fechada! ${data?.jogos||0} jogos guardados 🏆`);
    setConfirm(false);
    setTimeout(()=>reloadAll(), 1500);
  };

  if(!confirm) return (
    <button onClick={()=>setConfirm(true)} style={{width:"100%",background:"rgba(124,58,237,0.1)",border:"2px solid rgba(124,58,237,0.4)",borderRadius:12,padding:"12px 16px",cursor:"pointer",display:"flex",alignItems:"center",gap:10,textAlign:"left"}}>
      <span style={{fontSize:22}}>🏁</span>
      <div>
        <div style={{color:"#c084fc",fontSize:13,fontWeight:800}}>Terminar Época</div>
        <div style={{color:"#aab3a3",fontSize:11}}>Guarda as estatísticas na época e começa a nova do zero</div>
      </div>
    </button>
  );

  return (
    <div style={{background:"rgba(124,58,237,0.1)",border:"2px solid #7c3aed",borderRadius:12,padding:14}}>
      <div style={{fontSize:13,fontWeight:700,color:"#c084fc",marginBottom:10}}>🏁 Terminar Época</div>
      <div style={{marginBottom:10}}>
        <div style={{fontSize:11,color:"#aab3a3",marginBottom:4}}>NOME DA ÉPOCA</div>
        <input className="text-input" value={seasonName} onChange={e=>setSeasonName(e.target.value)} placeholder="Ex: 2026"/>
      </div>
      <div style={{fontSize:11,color:"#aab3a3",marginBottom:12}}>
        As estatísticas desta época (jogos, vitórias, MVPs e melhor série) ficam guardadas em 🏁 Épocas e a nova época começa do zero. Os jogos não são apagados, e as confirmações do próximo jogo, as dívidas e os pagamentos ficam como estão.
      </div>
      <div style={{display:"flex",gap:8}}>
        <button onClick={handleTerminar} disabled={loading} style={{flex:1,padding:"10px",background:"#7c3aed",border:"none",borderRadius:10,color:"white",fontWeight:800,fontSize:12,cursor:"pointer"}}>
          {loading?"A guardar...":"✓ Confirmar"}
        </button>
        <button onClick={()=>setConfirm(false)} style={{flex:1,padding:"10px",background:"#262626",border:"none",borderRadius:10,color:"#aab3a3",fontWeight:700,fontSize:12,cursor:"pointer"}}>
          Cancelar
        </button>
      </div>
    </div>
  );
}

// ── GROUP CARD (MEUS GRUPOS) ──────────────────────────────────────────────────
function GroupCard({pg, group, loading, onSelect, setLoading, onLeave, onDelete}) {
  const [status, setStatus] = useState(null);
  const [showOptions, setShowOptions] = useState(false);
  const [showNewAdmin, setShowNewAdmin] = useState(false);
  const [members, setMembers] = useState([]);

  useEffect(()=>{
    if(!pg.group_id) return;
    (async()=>{
      const{data:gi}=await supabase.from("game_info").select("date,time").eq("group_id",pg.group_id).maybeSingle();
      if(!gi) return;
      const{data:pg2}=await supabase.from("player_groups").select("player_id").eq("group_id",pg.group_id).eq("status","in");
      const confirmed=pg2?.length||0;
      const gameDate=new Date(gi.date+"T"+gi.time);
      const now=new Date();
      const diff=gameDate-now;
      const days=Math.floor(diff/86400000);
      let msg="";
      if(days===0) msg="🔥 Jogo hoje!";
      else if(days===1) msg="⚽ Jogo amanhã";
      else if(days>0&&days<=7) msg=`📅 Jogo em ${days} dias`;
      // Mais de uma semana à frente continua a ser o próximo jogo — dizia
      // "Sem jogo próximo" a um grupo com jogo marcado para daqui a 9 dias.
      else if(days>7) msg=`📅 Jogo a ${gameDate.getDate()}/${String(gameDate.getMonth()+1).padStart(2,"0")}`;
      else msg="Sem jogo próximo";
      setStatus({msg, confirmed});
    })();
  },[pg.group_id]);

  const handleLeaveAdmin = async() => {
    // Buscar membros para nomear novo admin. Em duas leituras: não há chave
    // estrangeira entre player_groups e players, por isso a leitura embutida
    // (players(id,name)) falhava sempre e a lista aparecia vazia. Só entram
    // membros ativos e nunca convidados — um convidado é apagado no fecho do
    // jogo e o grupo ficava sem admin. (O filtro is_admin=false já deixa de
    // fora quem está a sair; havia também um .neq com pg.player_id, que não
    // existe nesta linha — mandava "undefined" e o pedido falhava sempre.)
    const{data:ligacoes}=await supabase.from("player_groups").select("player_id").eq("group_id",pg.group_id).eq("is_admin",false).eq("membership_status","active");
    const ids=(ligacoes||[]).map(l=>l.player_id);
    const{data:pessoas}=ids.length?await supabase.from("players").select("id,name,is_guest").in("id",ids):{data:[]};
    setMembers((pessoas||[]).filter(p=>!p.is_guest).sort((a,b)=>a.name.localeCompare(b.name,"pt")));
    setShowNewAdmin(true);
  };

  const handleNewAdmin = async(newAdminId) => {
    // Promover novo admin. Se isto falhar não se sai do grupo — saía na mesma
    // e o grupo ficava sem ninguém a mandar.
    const{error}=await supabase.from("player_groups").update({is_admin:true}).eq("player_id",newAdminId).eq("group_id",pg.group_id);
    if(error){ await askChoice("Não foi possível passar o grupo a essa pessoa. Tenta outra vez.",[{label:"OK",value:true,neutral:true}]); return; }
    await supabase.from("players").update({is_admin:true}).eq("id",newAdminId);
    // Remover admin atual
    if(onLeave) await onLeave(pg.group_id);
  };

  return (
    <div style={{background:"#141414",border:"1px solid #262626",borderRadius:14,overflow:"hidden"}}>
      <button onClick={async()=>{ setLoading(pg.group_id); await onSelect(pg.group_id); setLoading(null); }} style={{width:"100%",background:"transparent",border:"none",padding:"16px",cursor:"pointer",display:"flex",alignItems:"center",gap:14,textAlign:"left"}}>
        <div style={{width:44,height:44,background:"rgba(30,168,81,0.15)",border:"1px solid #1ea85133",borderRadius:12,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,fontSize:22}}>
          ⚽
        </div>
        <div style={{flex:1,minWidth:0}}>
          <div style={{color:"white",fontSize:15,fontWeight:700,marginBottom:3}}>{group.name}</div>
          <div style={{color:"#98a290",fontSize:12,display:"flex",gap:8,flexWrap:"wrap",alignItems:"center"}}>
            {group.time&&<span>🕐 {group.time}</span>}
            {group.location&&<span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",maxWidth:120}}>📍 {group.location}</span>}
          </div>
          {status&&<div style={{marginTop:4,fontSize:11,color:"#aab3a3"}}>{status.msg} · {status.confirmed} confirmados</div>}
          {pg.is_admin&&<div style={{marginTop:4}}><span style={{background:"rgba(212,175,55,0.15)",color:"#d4af37",fontSize:10,fontWeight:700,padding:"2px 8px",borderRadius:20}}>Admin</span></div>}
        </div>
        {loading===pg.group_id
          ?<div style={{width:20,height:20,border:"2px solid #1ea851",borderTopColor:"transparent",borderRadius:"50%",animation:"spin 0.8s linear infinite",flexShrink:0}}/>
          :<Icon name="right" size={16}/>
        }
      </button>

      {/* Opções de sair/apagar */}
      <div style={{borderTop:"1px solid #262626",padding:"8px 16px",display:"flex",gap:8}}>
        {pg.is_admin
          ?<>
            <button onClick={()=>setShowOptions(v=>!v)} style={{flex:1,padding:"6px",borderRadius:8,border:"1px solid #262626",background:"transparent",color:"#aab3a3",fontSize:11,cursor:"pointer",fontWeight:600}}>
              ⚙️ Gerir grupo
            </button>
          </>
          :<button onClick={async()=>{ if(await askConfirm("Tens a certeza que queres sair deste grupo?",{danger:true,confirmLabel:"Sair"})) onLeave&&onLeave(pg.group_id); }} style={{flex:1,padding:"6px",borderRadius:8,border:"1px solid rgba(239,68,68,0.3)",background:"transparent",color:"#f87171",fontSize:11,cursor:"pointer",fontWeight:600}}>
            🚪 Sair do grupo
          </button>
        }
      </div>

      {/* Opções admin */}
      {showOptions&&pg.is_admin&&<div style={{borderTop:"1px solid #262626",padding:"10px 16px",display:"flex",flexDirection:"column",gap:6}}>
        <button onClick={handleLeaveAdmin} style={{width:"100%",padding:"8px",borderRadius:8,border:"1px solid rgba(239,68,68,0.3)",background:"transparent",color:"#f87171",fontSize:12,cursor:"pointer",fontWeight:600}}>
          🚪 Sair e nomear novo admin
        </button>
        <button onClick={async()=>{ if(await askConfirm("Tens a certeza que queres APAGAR este grupo? Esta ação é irreversível!",{danger:true,confirmLabel:"Apagar"})) onDelete&&onDelete(pg.group_id); }} style={{width:"100%",padding:"8px",borderRadius:8,border:"1px solid rgba(239,68,68,0.5)",background:"rgba(239,68,68,0.1)",color:"#f87171",fontSize:12,cursor:"pointer",fontWeight:700}}>
          🗑️ Apagar grupo
        </button>
      </div>}

      {/* Nomear novo admin */}
      {showNewAdmin&&<div style={{borderTop:"1px solid #262626",padding:"12px 16px"}}>
        <div style={{fontSize:12,fontWeight:700,color:"white",marginBottom:8}}>Escolhe o novo admin:</div>
        {members.length===0
          ?<div style={{fontSize:12,color:"#aab3a3"}}>Não há outros membros no grupo.</div>
          :<div style={{display:"flex",flexDirection:"column",gap:6}}>
            {members.map(m=>(
              <button key={m.id} onClick={()=>handleNewAdmin(m.id)} style={{width:"100%",padding:"8px 12px",borderRadius:8,border:"1px solid #2563eb",background:"rgba(37,99,235,0.1)",color:"#93c5fd",fontSize:12,cursor:"pointer",fontWeight:700,textAlign:"left"}}>
                👤 {m.name}
              </button>
            ))}
          </div>
        }
        <button onClick={()=>setShowNewAdmin(false)} style={{width:"100%",marginTop:8,padding:"6px",borderRadius:8,border:"1px solid #262626",background:"transparent",color:"#aab3a3",fontSize:11,cursor:"pointer"}}>Cancelar</button>
      </div>}
    </div>
  );
}

// ── GROUP CODE CARD ───────────────────────────────────────────────────────────
// ── OPEN SLOT CARD (vaga aberta para este jogo) ──────────────────────────────
function OpenSlotCard({gameInfo, groupId, showToast}) {
  const [enabled, setEnabled] = useState(!!gameInfo?.open_join_enabled);
  const [code, setCode] = useState(gameInfo?.open_join_code||null);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(()=>{
    setEnabled(!!gameInfo?.open_join_enabled);
    setCode(gameInfo?.open_join_code||null);
  },[gameInfo?.open_join_enabled,gameInfo?.open_join_code]);

  const generateCode = () => {
    const chars="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let c="VAGA-";
    for(let i=0;i<4;i++) c+=chars[Math.floor(Math.random()*chars.length)];
    return c;
  };

  const handleToggle = async(next) => {
    if(!gameInfo?.id) return;
    setSaving(true);
    const newCode = next ? (code || generateCode()) : code;
    const{error}=await supabase.from("game_info").update({open_join_enabled:next, open_join_code:newCode}).eq("id",gameInfo.id);
    setSaving(false);
    if(error){ showToast("Erro ao atualizar vaga aberta","err"); return; }
    setEnabled(next);
    setCode(newCode);
    showToast(next?"Vaga aberta ativada ✓":"Vaga aberta desativada ✓");
  };

  const link = code ? `https://hojehajogo.pt?vaga=${code}` : "";
  const handleShare = () => {
    if(navigator.share){ navigator.share({title:"Hoje Há Jogo",text:"Falta gente para o nosso jogo — entra por aqui, sem precisares de conta!",url:link}); }
    else { navigator.clipboard.writeText(link).then(()=>{ setCopied(true); setTimeout(()=>setCopied(false),2500); showToast("Link copiado ✓"); }); }
  };

  return (
    <div style={{marginBottom:12}}>
      <label className="field-label">🌐 Vaga aberta para este jogo</label>
      <p style={{fontSize:11,color:"#aab3a3",marginBottom:8}}>Gera um link que qualquer pessoa pode usar para se juntar a este jogo, sem precisar de conta nem de aprovação — útil quando falta gente para completar.</p>
      <div style={{display:"flex",gap:8,marginBottom:enabled?12:0}}>
        {[{v:true,l:"Ligado"},{v:false,l:"Desligado"}].map(({v,l})=>(
          <button key={l} disabled={saving} onClick={()=>handleToggle(v)} style={{flex:1,padding:"10px",borderRadius:10,border:`2px solid ${enabled===v?"#1ea851":"#262626"}`,background:enabled===v?"rgba(30,168,81,0.15)":"#141414",color:enabled===v?"#4ade80":"#aab3a3",fontWeight:800,fontSize:13,cursor:saving?"default":"pointer"}}>{l}</button>
        ))}
      </div>
      {enabled&&code&&(
        <div style={{background:"#141414",border:"1px solid #262626",borderRadius:12,padding:"12px 14px"}}>
          <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:20,color:"#d4af37",letterSpacing:3,marginBottom:8,wordBreak:"break-all"}}>{code}</div>
          <div style={{display:"flex",gap:8}}>
            <button onClick={()=>{navigator.clipboard.writeText(link);setCopied(true);setTimeout(()=>setCopied(false),2500);showToast("Link copiado ✓");}} style={{flex:1,padding:"9px",background:"rgba(212,175,55,0.1)",border:"1px solid #d4af37",borderRadius:10,color:copied?"#4ade80":"#d4af37",fontWeight:700,fontSize:12,cursor:"pointer"}}>
              {copied?"Copiado!":"Copiar link"}
            </button>
            <button onClick={handleShare} style={{flex:1,padding:"9px",background:"#d4af37",border:"none",borderRadius:10,color:"#0a0b08",fontWeight:800,fontSize:12,cursor:"pointer"}}>Partilhar</button>
          </div>
        </div>
      )}
    </div>
  );
}

function GroupCodeCard({groupId, isAdmin=false, showToast=()=>{}}) {
  const [code, setCode] = useState(null);
  const [copied, setCopied] = useState(false);
  const [showQR, setShowQR] = useState(false);
  const qrRef = useRef(null);

  useEffect(()=>{
    if(!groupId) return;
    supabase.from("groups").select("invite_code").eq("id",groupId).maybeSingle().then(({data})=>{ if(data) setCode(data.invite_code); });
  },[groupId]);

  useEffect(()=>{
    if(!showQR||!code||!qrRef.current) return;
    qrRef.current.innerHTML="";
    if(window.QRCode){
      new window.QRCode(qrRef.current,{text:`https://hojehajogo.pt?code=${code}`,width:180,height:180,colorDark:"#d4af37",colorLight:"#111111",correctLevel:window.QRCode.CorrectLevel.M});
    }
  },[showQR,code]);

  if(!code) return null;

  const handleRefreshCode=async()=>{
    const chars="ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    // Só um "código inválido" quer dizer que está livre. Antes, um erro de rede
    // ou o limite de tentativas a responder 429 também contavam como livre, e a
    // volta terminava com um código que ninguém chegou a verificar.
    let newCode=null;
    for(let tentativa=0; tentativa<8 && !newCode; tentativa++){
      let candidato="HHJ-";
      for(let i=0;i<4;i++) candidato+=chars[Math.floor(Math.random()*chars.length)];
      let check;
      try { check=await callVerifyInvite(candidato); } catch(e) { check=null; }
      if(check?.error==="Código inválido ou expirado.") newCode=candidato;
      else if(check?.group) continue;   // ocupado, tenta outro
      else { showToast("Não foi possível gerar um código novo. Tenta outra vez.","err"); return; }
    }
    if(!newCode){ showToast("Não foi possível gerar um código novo. Tenta outra vez.","err"); return; }
    const{error}=await supabase.from("groups").update({invite_code:newCode}).eq("id",groupId);
    if(error){ showToast("Não foi possível guardar o código novo.","err"); return; }
    setCode(newCode);
    setShowQR(false);
  };

  const handleShare=()=>{
    // A mesma mensagem que os outros botões de convite da app.
    const t=inviteMessage(code);
    if(navigator.share){ navigator.share({title:"Hoje Há Jogo",text:t}).catch(()=>{}); }
    else { navigator.clipboard.writeText(t).then(()=>{ setCopied(true); setTimeout(()=>setCopied(false),2000); }); }
  };

  return (
    <div style={{marginTop:16,background:"#141414",border:"1px solid #262626",borderRadius:14,padding:"14px 16px"}}>
      <div style={{fontSize:10.5,fontWeight:700,color:"#98a290",letterSpacing:2,marginBottom:8}}>CÓDIGO DO GRUPO</div>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:showQR?12:0,flexWrap:"wrap",gap:8}}>
        <div style={{fontFamily:"'Bebas Neue',cursive",fontSize:28,color:"#ffffff",letterSpacing:5}}>{code}</div>
        <div style={{display:"flex",gap:6}}>
          {isAdmin&&<button onClick={handleRefreshCode} aria-label="Gerar novo código" title="Gerar novo código" style={{background:"rgba(255,255,255,0.03)",border:"1px solid #262626",borderRadius:8,padding:"7px 10px",color:"#aab3a3",fontWeight:700,fontSize:11,cursor:"pointer"}}>
            🔄
          </button>}
          <button onClick={()=>setShowQR(v=>!v)} aria-label="Mostrar código QR" style={{background:showQR?"rgba(74,222,128,0.15)":"rgba(255,255,255,0.05)",border:`1px solid ${showQR?"#4ade80":"#262626"}`,borderRadius:8,padding:"7px 10px",color:showQR?"#4ade80":"#aab3a3",fontWeight:700,fontSize:11,cursor:"pointer"}}>
            QR
          </button>
          <button onClick={()=>{navigator.clipboard.writeText(code).then(()=>{setCopied(true);setTimeout(()=>setCopied(false),2000);});}} style={{background:"#141414",border:"1px solid #262626",borderRadius:8,padding:"7px 12px",color:copied?"#4ade80":"white",fontWeight:700,fontSize:11,cursor:"pointer",display:"flex",alignItems:"center",gap:5}}>
            <Icon name="copy" size={13}/>{copied?"Copiado!":"Copiar"}
          </button>
          <button onClick={handleShare} style={{background:"#d4af37",border:"none",borderRadius:8,padding:"7px 12px",color:"#0a0b08",fontWeight:800,fontSize:11,cursor:"pointer",display:"flex",alignItems:"center",gap:5}}>
            <Icon name="share" size={13}/>Partilhar
          </button>
        </div>
      </div>
      {showQR&&(
        <div style={{textAlign:"center",padding:"12px 0 4px"}}>
          <div ref={qrRef} style={{display:"inline-block",background:"#141414",padding:8,borderRadius:8}}/>
          <div style={{fontSize:11,color:"#98a290",marginTop:8}}>Aponta a câmara para entrar no grupo</div>
        </div>
      )}
    </div>
  );
}

// ── CSS ──────────────────────────────────────────────────────────────────────
function getCss() {
  return `
@import url('https://fonts.googleapis.com/css2?family=Bebas+Neue&family=DM+Sans:wght@400;600;700;800&family=UnifrakturMaguntia&family=Old+Standard+TT:ital,wght@0,400;0,700;1,400&family=Playfair+Display:wght@800;900&display=swap');
@keyframes pulse-gold{0%,100%{box-shadow:0 0 0 0 rgba(212,175,55,0.3)}50%{box-shadow:0 0 0 8px rgba(212,175,55,0)}}@keyframes spin{to{transform:rotate(360deg);}}
@keyframes fadeIn{from{opacity:0;transform:translateY(6px);}to{opacity:1;transform:none;}}
/* Quem pediu ao sistema para reduzir movimento tem motivo para isso. O conteúdo
   aparece na mesma; o que desaparece é o deslize. */
@media (prefers-reduced-motion: reduce){
  *,*::before,*::after{animation-duration:0.01ms!important;animation-iteration-count:1!important;transition-duration:0.01ms!important;}
}
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
/* "Aceso": em vez de mudar de cor, quem navega por teclado vê um anel
   dourado à volta do elemento focado — funciona em qualquer fundo e não
   compete com as cores de estado (verde/vermelho/âmbar) já usadas nos
   próprios elementos. */
button:focus-visible,a:focus-visible,input:focus-visible,textarea:focus-visible,select:focus-visible{outline:none;box-shadow:0 0 0 2px rgba(212,175,55,0.6);}
.text-input:focus-visible{box-shadow:0 0 0 2px rgba(212,175,55,0.6);}
body{background:#0a0b08;font-family:'DM Sans',sans-serif;color:#f0f0f0;min-height:100vh;}
/* Os botões e campos não herdam o tipo de letra por omissão: a barra de baixo,
   o Chat/Zona/Novidades e quase todos os botões apareciam em Arial. */
button,input,textarea,select{font-family:inherit;}
/* Campos de escrita a 16px: abaixo disto o iPhone amplia o ecrã sozinho ao
   tocar num campo — era essa a razão do bloqueio de zoom, que agora saiu
   (quem vê mal pode voltar a fazer zoom com dois dedos). */
input,textarea,select{font-size:16px !important;}
.screen{min-height:100vh;display:flex;flex-direction:column;max-width:480px;margin:0 auto;}
.spinner{width:36px;height:36px;border:4px solid rgba(255,255,255,0.3);border-top-color:white;border-radius:50%;animation:spin 0.8s linear infinite;}

.field-nav-btn{background:transparent;border:none;border-radius:8px;padding:6px;color:#aab3a3;cursor:pointer;display:flex;align-items:center;justify-content:center;}
.field-nav-btn:hover{background:rgba(255,255,255,0.05);}
.body{flex:1;background:#0a0b08;color:#f0f0f0;padding:16px 16px 48px;}
.topbar{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px;}
.topbar-name{font-size:14px;color:#4ade80;font-weight:700;}
.section-label{font-size:10px;font-weight:800;letter-spacing:1.5px;color:#aab3a3;text-transform:uppercase;margin-bottom:8px;display:flex;align-items:center;gap:5px;}
.av-guest{width:28px;height:28px;border-radius:50%;background:#1c2016;border:1px dashed #98a290;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:#c9cdbf;flex-shrink:0;}
.btn-primary{background:#1ea851;color:white;border:none;border-radius:10px;padding:11px 18px;font-weight:800;cursor:pointer;font-size:13px;font-family:'DM Sans',sans-serif;display:flex;align-items:center;gap:6px;box-shadow:0 2px 8px rgba(0,0,0,0.45);}
.btn-primary:hover{background:#178742;}
.btn-big{width:100%;padding:13px;border-radius:12px;border:none;cursor:pointer;font-size:14px;font-weight:800;font-family:'Bebas Neue',cursive;letter-spacing:1.5px;display:flex;align-items:center;justify-content:center;gap:8px;margin-bottom:14px;box-shadow:0 6px 16px rgba(0,0,0,0.25);}
.btn-big:hover{filter:brightness(1.08);}
.btn-green{background:linear-gradient(180deg,#2fd66b,#1ea851);color:#04240f;}.btn-red{background:rgba(239,68,68,0.08);border:1px solid rgba(248,113,113,0.45);color:#f87171;box-shadow:none;}
/* O "não vou" é uma resposta legítima, não um cancelamento — por isso fica
   discreto ao lado do verde, em vez de gritar a vermelho como o "já não vou". */
.btn-nao{background:#141414;border:2px solid #3a2020;color:#d6a1a1;box-shadow:none;}
.btn-nao:hover{border-color:#5c2c2c;color:#f0b8b8;}
.btn-add{background:#1ea851;color:white;border:none;border-radius:10px;padding:10px 13px;cursor:pointer;display:flex;align-items:center;flex-shrink:0;}
.lembrar-sem-resposta{display:flex;align-items:center;justify-content:center;gap:8px;margin-top:10px;min-height:44px;padding:10px 14px;border-radius:10px;background:#0a0b08;border:1px solid #2e3324;color:#e9eadf;font-size:13px;font-weight:700;text-decoration:none;transition:background .15s,transform .1s;}
.lembrar-sem-resposta svg{color:#4ade80;}
.lembrar-sem-resposta:active{transform:scale(.98);background:#141414;}
.lembrar-sem-resposta:focus-visible{outline:2px solid #fff;outline-offset:2px;}
.convidar-grupo{display:flex;align-items:center;justify-content:center;gap:7px;min-height:46px;padding:7px 10px;border-radius:10px;background:rgba(37,211,102,0.12);border:1px solid rgba(37,211,102,0.45);color:#4ade80;text-decoration:none;text-align:left;transition:background .15s,transform .1s;}
.convidar-grupo span{display:flex;flex-direction:column;line-height:1.05;}
.convidar-grupo b{font-size:13px;font-weight:800;color:#eafff1;}
.convidar-grupo small{font-size:10.5px;font-weight:700;color:#4ade80;letter-spacing:.2px;}
.convidar-grupo:active{transform:scale(.97);background:rgba(37,211,102,0.2);}
.convidar-grupo:focus-visible{outline:2px solid #fff;outline-offset:2px;}
.btn-danger-full{background:rgba(239,68,68,0.15);color:#f87171;border:1px solid rgba(239,68,68,0.3);border-radius:10px;padding:12px;font-weight:800;cursor:pointer;font-size:12px;font-family:'DM Sans',sans-serif;width:100%;text-align:center;}
.icon-ghost{background:transparent;border:none;border-radius:8px;padding:7px;min-width:40px;min-height:40px;justify-content:center;color:#aab3a3;cursor:pointer;display:flex;align-items:center;}
.icon-ghost:hover{background:#1a2e1a;color:#f0f0f0;}
.icon-danger{background:rgba(239,68,68,0.15);border:none;border-radius:8px;padding:7px;color:#f87171;cursor:pointer;display:flex;flex-shrink:0;}
.status-banner{border-radius:14px;padding:12px 14px;display:flex;align-items:center;gap:12px;margin-bottom:14px;box-shadow:0 2px 8px rgba(0,0,0,0.45);}
.sb-in{background:rgba(34,197,94,0.15);border:1px solid rgba(34,197,94,0.3);}
.sb-wait{background:rgba(217,119,6,0.15);border:1px solid rgba(217,119,6,0.3);}
.sb-out{background:#141414;border:2px solid #262626;}
.sb-nao{background:rgba(239,68,68,0.10);border:1px solid rgba(239,68,68,0.28);}
.sb-icon{font-size:22px;}.sb-title{font-size:14px;font-weight:800;color:#f0f0f0;}.sb-sub{font-size:11px;color:#aab3a3;margin-top:2px;}
.player-list{display:flex;flex-direction:column;gap:5px;margin-bottom:4px;}
.list-row{display:flex;align-items:center;gap:8px;background:#141414;border-radius:10px;padding:9px 12px;border:1px solid #262626;}
.row-guest{border-style:dashed;border-color:#3a3f2e;}
.list-num{font-size:10px;color:#aab3a3;width:14px;text-align:center;flex-shrink:0;}
.list-info{display:flex;flex-direction:column;flex:1;min-width:0;}
.list-name{font-size:13px;font-weight:700;color:#f0f0f0;}
.guest-sub{font-size:11px;color:#aab3a3;margin-top:1px;}
.admin-chip{color:#d4af37;}
.empty-msg{font-size:12px;color:#aab3a3;text-align:center;padding:12px 0;}
.paid-chip,.paid-btn{font-size:11px;font-weight:700;border-radius:8px;padding:4px 9px;flex-shrink:0;}.paid-btn{min-height:34px;padding:6px 11px;}
.paid-chip{border:none;}.paid-btn{border:none;cursor:pointer;display:flex;align-items:center;gap:3px;font-family:'DM Sans',sans-serif;}
.paid-yes{background:rgba(34,197,94,0.2);color:#4ade80;}.paid-no{background:rgba(239,68,68,0.2);color:#f87171;}.st-wait{background:rgba(217,119,6,0.18);color:#fbbf24;}.st-none{background:#262626;color:#aab3a3;}
.tabs{display:flex;gap:2px;background:#141414;border-radius:10px;padding:3px;margin-bottom:14px;border:1px solid #262626;}
.tab{flex:1;padding:9px 2px;min-height:40px;border-radius:8px;border:none;cursor:pointer;background:transparent;color:#aab3a3;font-size:13px;font-weight:700;font-family:'DM Sans',sans-serif;transition:all .15s;}
.tab-active{background:#262626;color:#ffffff;}
.guest-locked{background:#0f1c14;border:2px dashed #262626;border-radius:10px;padding:14px;text-align:center;font-size:13px;color:#aab3a3;}
.guest-hint{background:rgba(217,119,6,0.15);border:1px solid rgba(217,119,6,0.3);border-radius:10px;padding:9px 12px;font-size:11px;color:#fbbf24;font-weight:600;margin-bottom:8px;}
.add-guest-row{display:flex;gap:8px;margin-bottom:8px;}
.guest-row{display:flex;align-items:center;gap:8px;background:#141414;border-radius:10px;padding:8px 10px;margin-top:6px;border:1px dashed #3a3f2e;}
.guest-row-name{flex:1;font-size:13px;font-weight:700;color:#f0f0f0;}
.tag-guest{font-size:10px;font-weight:700;background:rgba(168,85,247,0.2);color:#c084fc;border-radius:20px;padding:2px 8px;flex-shrink:0;}
.text-input{background:#0f0f0f;border:2px solid #262626;border-radius:10px;padding:10px 14px;color:#f0f0f0;font-size:13px;font-family:'DM Sans',sans-serif;outline:none;width:100%;}
.text-input:focus{border-color:#2fd66b;}
.text-input::placeholder{color:#98a290;}
.text-input:-webkit-autofill,.text-input:-webkit-autofill:hover,.text-input:-webkit-autofill:focus{-webkit-text-fill-color:#f0f0f0;-webkit-box-shadow:0 0 0px 1000px #0f0f0f inset;box-shadow:0 0 0px 1000px #0f0f0f inset;transition:background-color 9999s ease-in-out 0s;}
input[type="date"],input[type="time"]{color-scheme:dark;}
select.text-input{appearance:none;}
.game-info-card{background:#141414;border:2px solid #262626;border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:10px;}
.game-info-header{display:flex;align-items:center;gap:6px;font-size:11px;font-weight:800;letter-spacing:1px;color:#d4af37;text-transform:uppercase;}
.field-label{font-size:11px;font-weight:700;color:#aab3a3;display:flex;align-items:center;gap:4px;margin-bottom:4px;}
.date-time-row{display:flex;gap:10px;}
.btn-save{width:100%;padding:11px;border-radius:10px;border:2px solid #262626;background:#0f1c14;color:#aab3a3;font-weight:800;font-size:12px;font-family:'DM Sans',sans-serif;cursor:not-allowed;display:flex;align-items:center;justify-content:center;gap:6px;transition:all .2s;}
.btn-save-active{background:#1ea851;color:white;border-color:#1ea851;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,0.45);}
.btn-save-active:hover{background:#15803d;}
.hero-titulo{font-family:'Bebas Neue',cursive;font-weight:400;font-size:42px;color:#fff;letter-spacing:.5px;line-height:1.02;margin:0 0 8px;text-wrap:balance;}
.hero-dor{font-family:'Bebas Neue',cursive;font-size:25px;color:#d4af37;letter-spacing:.5px;line-height:1.1;margin:0 auto 24px;max-width:330px;text-wrap:balance;}
.hero-cta{display:block;width:100%;max-width:340px;margin:0 auto;padding:18px 16px;background:#d4af37;border:none;border-radius:14px;color:#0a0b08;font-weight:800;font-size:17px;cursor:pointer;box-shadow:0 10px 30px -10px rgba(212,175,55,.55);}
.hero-cta:active{transform:scale(.98);}
.hero-link{background:none;border:none;color:#d4af37;font-weight:700;font-size:14.5px;padding:6px 10px 6px;margin-top:26px;cursor:pointer;}
.hero-entrar{display:block;width:100%;max-width:340px;margin:12px auto 4px;padding:16px;background:#16a34a;border:none;border-radius:14px;color:#fff;font-weight:800;font-size:17px;cursor:pointer;box-shadow:0 10px 30px -10px rgba(22,163,74,.6);}
.hero-entrar:active{transform:scale(.98);}
.topo-entrar{background:#16a34a;border:none;border-radius:999px;color:#fff;font-weight:800;font-size:14px;padding:9px 18px;cursor:pointer;}
.topo-entrar:focus-visible{outline:2px solid #fff;outline-offset:3px;}
.hero-entrar:focus-visible{outline:2px solid #fff;outline-offset:3px;}
.hero-cta:focus-visible,.hero-link:focus-visible,.ecras-pontos button:focus-visible{outline:2px solid #fff;outline-offset:3px;}
.ecras{margin:30px auto 26px;}
.ecras-fila{max-width:250px;margin:0 auto;}
.ecra{margin:0;display:none;}
.ecra-ativo{display:block;animation:ecraEntra .45s ease;}
@keyframes ecraEntra{from{opacity:0;transform:translateY(6px);}to{opacity:1;transform:none;}}
.ecra-moldura{background:#0d0f0a;border:2px solid #24291b;border-radius:28px;padding:7px;box-shadow:0 30px 70px -20px rgba(0,0,0,.8),0 0 0 1px rgba(212,175,55,.06);}
.ecra-moldura img{display:block;width:100%;height:auto;aspect-ratio:390/740;object-fit:contain;object-position:top;background:#0a0b08;border-radius:21px;}
.ecra figcaption{font-size:13px;color:#a3a897;margin-top:12px;font-weight:600;}
.ecras-pontos{display:flex;gap:2px;justify-content:center;margin-top:6px;}
.ecras-pontos button{width:28px;height:28px;border:none;background:none;padding:0;cursor:pointer;display:flex;align-items:center;justify-content:center;}
.ecras-pontos button::after{content:"";width:8px;height:8px;border-radius:50%;background:#2e3324;}
.ecras-pontos button.on::after{background:#d4af37;}
@media (min-width:900px){.hero-titulo{font-size:72px;}.hero-dor{font-size:38px;max-width:none;}.ecras-fila{max-width:860px;display:flex;gap:28px;justify-content:center;}.ecra{display:block;flex:1;max-width:250px;animation:none;}.ecras-pontos{display:none;}}
@media (prefers-reduced-motion:reduce){.ecra-ativo{animation:none;}}
.toast{position:fixed;top:16px;left:50%;transform:translateX(-50%);border-radius:12px;padding:11px 20px;font-size:13px;font-weight:700;color:white;z-index:9999;box-shadow:0 8px 24px rgba(0,0,0,.4);width:max-content;max-width:calc(100vw - 32px);display:flex;align-items:center;gap:4px;line-height:1.35;font-family:'DM Sans',sans-serif;}
.toast-undo{margin-left:12px;flex-shrink:0;white-space:nowrap;background:rgba(0,0,0,.28);border:1px solid rgba(255,255,255,.55);border-radius:8px;color:white;font:inherit;font-weight:800;padding:4px 12px;cursor:pointer;}
.toast-ok{background:#1ea851;}.toast-warn{background:#d97706;}.toast-err{background:#dc2626;}
`;
}
