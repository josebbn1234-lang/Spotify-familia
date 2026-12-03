// Servidor do Controle Spotify Família
// Usa Express (rotas) + SQLite nativo do Node (node:sqlite) — não precisa instalar banco nenhum.

require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const nodemailer = require('nodemailer');
const cron = require('node-cron');

const PORTA = process.env.PORT || 3000;
const VALOR_PLANO = 42.0;   // valor total do plano
const MAX_INTEGRANTES = 6;  // limite do plano família

const LOGIN_USUARIO = process.env.LOGIN_USUARIO;
const LOGIN_SENHA = process.env.LOGIN_SENHA;
if (!LOGIN_USUARIO || !LOGIN_SENHA) {
  console.error('❌ Defina LOGIN_USUARIO e LOGIN_SENHA no arquivo .env (veja .env.example).');
  process.exit(1);
}

// ---------- Banco de dados ----------
const db = new DatabaseSync(process.env.DB_PATH || path.join(__dirname, 'spotify.db'));
db.exec(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS integrantes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    nome       TEXT NOT NULL,
    email      TEXT NOT NULL,
    telefone   TEXT NOT NULL,
    valor      REAL NOT NULL DEFAULT 0,   -- não é mais usado (valor agora é automático)
    criado_em  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );

  CREATE TABLE IF NOT EXISTS pagamentos (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    integrante_id  INTEGER NOT NULL REFERENCES integrantes(id) ON DELETE CASCADE,
    mes            TEXT NOT NULL,          -- formato AAAA-MM
    pago_em        TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    UNIQUE (integrante_id, mes)
  );
`);

// Migração segura: só adiciona colunas que ainda não existem, sem apagar nada.
const colunas = db.prepare('PRAGMA table_info(integrantes)').all().map((c) => c.name);
if (!colunas.includes('desde')) {
  db.exec("ALTER TABLE integrantes ADD COLUMN desde TEXT NOT NULL DEFAULT '2000-01'");
}
if (!colunas.includes('ate')) {
  db.exec('ALTER TABLE integrantes ADD COLUMN ate TEXT');
}

// Tabelas novas (CREATE TABLE IF NOT EXISTS: não apaga nada)
db.exec(`
  CREATE TABLE IF NOT EXISTS config (
    chave TEXT PRIMARY KEY,
    valor TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS envios (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    integrante_id  INTEGER NOT NULL REFERENCES integrantes(id) ON DELETE CASCADE,
    mes            TEXT NOT NULL,
    canal          TEXT NOT NULL CHECK (canal IN ('email','whatsapp')),
    tipo           TEXT NOT NULL CHECK (tipo IN ('manual','automatico')),
    status         TEXT NOT NULL CHECK (status IN ('ok','erro')),
    erro           TEXT,
    enviado_em     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
  CREATE INDEX IF NOT EXISTS idx_envios_mes ON envios (mes, integrante_id);
`);

const CONFIG_PADRAO = {
  email_assunto: 'Spotify Família — {mes}: sua parte é {valor}',
  email_texto: 'Oi {nome}! 🎵 Passando pra lembrar do Spotify Família de {mes}: sua parte é {valor} (R$ 42,00 ÷ {quantidade}). Pix: {pix}. Valeu!',
  whatsapp_texto: 'Oi {nome}! 🎵 Passando pra lembrar do Spotify Família de {mes}: sua parte é {valor} (R$ 42,00 ÷ {quantidade}). Pix: {pix}. Valeu!',
  pix: '',
  lembrete_dia: '5',
  lembrete_ativo: '0',
};
const inserirPadrao = db.prepare('INSERT OR IGNORE INTO config (chave, valor) VALUES (?, ?)');
for (const [k, v] of Object.entries(CONFIG_PADRAO)) inserirPadrao.run(k, v);

function lerConfig() {
  const cfg = { ...CONFIG_PADRAO };
  for (const r of db.prepare('SELECT chave, valor FROM config').all()) cfg[r.chave] = r.valor;
  return cfg;
}

// ---------- Utilitários ----------
const mesValido = (m) => typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);

function mesAnterior(m) {
  const [a, mm] = m.split('-').map(Number);
  const d = new Date(Date.UTC(a, mm - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

const arredondar = (v) => Math.round(v * 100) / 100;
const valorPorPessoa = (qtd) => (qtd > 0 ? arredondar(VALOR_PLANO / qtd) : 0);

const ATIVO = '(desde <= ? AND (ate IS NULL OR ate >= ?))';
const contarAtivos = (mes) =>
  db.prepare(`SELECT COUNT(*) AS n FROM integrantes WHERE ${ATIVO}`).get(mes, mes).n;

function validarIntegrante(body) {
  const nome = String(body.nome || '').trim();
  const email = String(body.email || '').trim();
  const telefone = String(body.telefone || '').trim();
  if (!nome) return { erro: 'Informe o nome.' };
  if (!/^\S+@\S+\.\S+$/.test(email)) return { erro: 'E-mail inválido.' };
  if (telefone.replace(/\D/g, '').length < 10) return { erro: 'Telefone inválido (use DDD + número).' };
  return { dados: { nome, email, telefone } };
}

// ---------- Login / sessões ----------
const SETE_DIAS = 7 * 24 * 60 * 60 * 1000;
const sessoes = new Map(); // token -> { usuario, expira }

// Compara textos sem vazar tempo. Os dois lados viram hash (32 bytes) → mesmo tamanho.
function iguais(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function lerCookie(req, nome) {
  const cab = req.headers.cookie || '';
  for (const parte of cab.split(';')) {
    const i = parte.indexOf('=');
    if (i > -1 && parte.slice(0, i).trim() === nome) {
      try { return decodeURIComponent(parte.slice(i + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function sessaoAtual(req) {
  const token = lerCookie(req, 'sessao');
  if (!token) return null;
  const s = sessoes.get(token);
  if (!s) return null;
  if (s.expira < Date.now()) { sessoes.delete(token); return null; }
  return { token, ...s };
}

const COOKIE_OPCOES = { httpOnly: true, sameSite: 'lax', path: '/' };

// Limite de tentativas: 5 erros seguidos do mesmo IP → bloqueio de 1 minuto
const tentativas = new Map(); // ip -> { erros, bloqueadoAte }
const MAX_ERROS = 5;
const BLOQUEIO_MS = 60 * 1000;

// ---------- App ----------
const app = express();
// Atrás do Cloudflare Tunnel (que fala com o servidor via localhost): confia no IP e no HTTPS informados por ele
// (em hospedagem na nuvem, defina TRUST_PROXY=1 para confiar no proxy da plataforma)
const tp = process.env.TRUST_PROXY;
app.set('trust proxy', tp === undefined ? 'loopback' : (/^\d+$/.test(tp) ? Number(tp) : tp));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Bloqueia toda a API para quem não está logado (menos login e sessão)
app.use('/api', (req, res, next) => {
  if (req.path === '/login' || req.path === '/sessao') return next();
  if (!sessaoAtual(req)) return res.status(401).json({ erro: 'Não autorizado.' });
  next();
});

app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const t = tentativas.get(ip) || { erros: 0, bloqueadoAte: 0 };
  if (t.bloqueadoAte > Date.now()) {
    return res.status(429).json({ erro: 'Muitas tentativas. Aguarde 1 minuto.' });
  }
  if (t.bloqueadoAte) { t.erros = 0; t.bloqueadoAte = 0; } // bloqueio acabou

  const { usuario, senha } = req.body || {};
  // & (e não &&) para sempre comparar os dois campos
  const ok = iguais(usuario ?? '', LOGIN_USUARIO) & iguais(senha ?? '', LOGIN_SENHA);

  if (!ok) {
    t.erros += 1;
    if (t.erros >= MAX_ERROS) t.bloqueadoAte = Date.now() + BLOQUEIO_MS;
    tentativas.set(ip, t);
    return res.status(401).json({ erro: 'Usuário ou senha incorretos.' });
  }

  tentativas.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  sessoes.set(token, { usuario: LOGIN_USUARIO, expira: Date.now() + SETE_DIAS });
  res.cookie('sessao', token, { ...COOKIE_OPCOES, secure: req.secure, maxAge: SETE_DIAS });
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const s = sessaoAtual(req);
  if (s) sessoes.delete(s.token);
  res.clearCookie('sessao', { ...COOKIE_OPCOES, secure: req.secure });
  res.json({ ok: true });
});

app.get('/api/sessao', (req, res) => {
  const s = sessaoAtual(req);
  res.json({ logado: !!s, usuario: s ? s.usuario : null });
});

// ---------- Mês ----------
// Integrantes ativos no mês (com pagamento ou null) + quem saiu no mês anterior
app.get('/api/mes/:mes', (req, res) => {
  const mes = req.params.mes;
  if (!mesValido(mes)) return res.status(400).json({ erro: 'Mês inválido.' });

  const integrantes = db.prepare(`
    SELECT i.id, i.nome, i.email, i.telefone, i.desde, i.ate, p.pago_em
    FROM integrantes i
    LEFT JOIN pagamentos p ON p.integrante_id = i.id AND p.mes = ?
    WHERE i.desde <= ? AND (i.ate IS NULL OR i.ate >= ?)
    ORDER BY i.id
  `).all(mes, mes, mes);

  // Cobranças já enviadas (com sucesso) neste mês, por pessoa
  const enviosMes = db.prepare(`
    SELECT integrante_id, canal, MAX(enviado_em) AS enviado_em
    FROM envios WHERE mes = ? AND status = 'ok' GROUP BY integrante_id, canal
  `).all(mes);
  for (const i of integrantes) {
    i.envios = enviosMes.filter((e) => e.integrante_id === i.id).map((e) => ({ canal: e.canal, enviado_em: e.enviado_em }));
  }

  const sairam = db.prepare(
    'SELECT id, nome, email, telefone, desde, ate FROM integrantes WHERE ate = ? ORDER BY id'
  ).all(mesAnterior(mes));

  res.json({
    mes,
    quantidade: integrantes.length,
    valorPorPessoa: valorPorPessoa(integrantes.length),
    valorPlano: VALOR_PLANO,
    integrantes,
    sairam,
  });
});

// ---------- Integrantes ----------
// Adiciona integrante a partir do mês informado (máx. 6 ativos em qualquer mês)
app.post('/api/integrantes', (req, res) => {
  const { mes } = req.body || {};
  if (!mesValido(mes)) return res.status(400).json({ erro: 'Mês inválido.' });
  const { erro, dados } = validarIntegrante(req.body);
  if (erro) return res.status(400).json({ erro });

  // A pessoa fica ativa de `mes` em diante: confere o mês e os meses futuros em que alguém entra.
  const futuros = db.prepare('SELECT DISTINCT desde FROM integrantes WHERE desde > ?').all(mes).map((r) => r.desde);
  for (const m of [mes, ...futuros]) {
    if (contarAtivos(m) >= MAX_INTEGRANTES) {
      return res.status(400).json({ erro: `O plano já tem ${MAX_INTEGRANTES} integrantes ativos.` });
    }
  }

  const r = db.prepare('INSERT INTO integrantes (nome, email, telefone, valor, desde) VALUES (?, ?, ?, 0, ?)')
    .run(dados.nome, dados.email, dados.telefone, mes);
  res.status(201).json({ id: Number(r.lastInsertRowid), ...dados, desde: mes, ate: null });
});

// Edita os dados (o valor é automático)
app.put('/api/integrantes/:id', (req, res) => {
  const { erro, dados } = validarIntegrante(req.body || {});
  if (erro) return res.status(400).json({ erro });
  const r = db.prepare('UPDATE integrantes SET nome=?, email=?, telefone=? WHERE id=?')
    .run(dados.nome, dados.email, dados.telefone, req.params.id);
  if (r.changes === 0) return res.status(404).json({ erro: 'Integrante não encontrado.' });
  res.json({ id: Number(req.params.id), ...dados });
});

// Saiu do plano a partir de `mes`
app.post('/api/integrantes/:id/sair', (req, res) => {
  const { mes } = req.body || {};
  if (!mesValido(mes)) return res.status(400).json({ erro: 'Mês inválido.' });
  const pessoa = db.prepare('SELECT * FROM integrantes WHERE id=?').get(req.params.id);
  if (!pessoa) return res.status(404).json({ erro: 'Integrante não encontrado.' });

  if (pessoa.desde >= mes) {
    // Entrou neste mês (ou depois): não há histórico anterior, apaga de vez
    db.prepare('DELETE FROM integrantes WHERE id=?').run(pessoa.id);
    return res.json({ ok: true, apagado: true });
  }
  const ultimo = mesAnterior(mes);
  if (pessoa.ate !== null && pessoa.ate < ultimo) {
    return res.status(400).json({ erro: 'Essa pessoa já tinha saído do plano antes desse mês.' });
  }
  db.prepare('UPDATE integrantes SET ate=? WHERE id=?').run(ultimo, pessoa.id);
  db.prepare('DELETE FROM pagamentos WHERE integrante_id=? AND mes >= ?').run(pessoa.id, mes);
  res.json({ ok: true, apagado: false, ate: ultimo });
});

// Apaga de vez, junto com os pagamentos (ON DELETE CASCADE)
app.delete('/api/integrantes/:id', (req, res) => {
  const r = db.prepare('DELETE FROM integrantes WHERE id=?').run(req.params.id);
  if (r.changes === 0) return res.status(404).json({ erro: 'Integrante não encontrado.' });
  res.json({ ok: true });
});

// ---------- Pagamentos ----------
function dadosPagamento(req, res) {
  const { integranteId, mes } = req.body || {};
  if (!mesValido(mes)) { res.status(400).json({ erro: 'Mês inválido.' }); return null; }
  const pessoa = db.prepare(`SELECT id FROM integrantes WHERE id=? AND ${ATIVO}`).get(integranteId, mes, mes);
  if (!pessoa) { res.status(400).json({ erro: 'Essa pessoa não está no plano nesse mês.' }); return null; }
  return { id: pessoa.id, mes };
}

app.post('/api/pagamentos', (req, res) => {
  const d = dadosPagamento(req, res);
  if (!d) return;
  db.prepare('INSERT OR IGNORE INTO pagamentos (integrante_id, mes) VALUES (?, ?)').run(d.id, d.mes);
  res.json({ ok: true });
});

app.delete('/api/pagamentos', (req, res) => {
  const { integranteId, mes } = req.body || {};
  if (!mesValido(mes)) return res.status(400).json({ erro: 'Mês inválido.' });
  db.prepare('DELETE FROM pagamentos WHERE integrante_id=? AND mes=?').run(integranteId, mes);
  res.json({ ok: true });
});

// ---------- Histórico ----------
// Últimos 12 meses que tiveram pagamento; o valor de cada mês usa quem estava ativo naquele mês
app.get('/api/historico', (req, res) => {
  const meses = db.prepare('SELECT DISTINCT mes FROM pagamentos ORDER BY mes DESC LIMIT 12')
    .all().map((r) => r.mes);
  const contaPagos = db.prepare(`
    SELECT COUNT(*) AS n FROM pagamentos p JOIN integrantes i ON i.id = p.integrante_id
    WHERE p.mes = ? AND i.desde <= ? AND (i.ate IS NULL OR i.ate >= ?)
  `);
  res.json(meses.map((mes) => {
    const qtd = contarAtivos(mes);
    const vpp = valorPorPessoa(qtd);
    const pagos = contaPagos.get(mes, mes, mes).n;
    return { mes, integrantes: qtd, valorPorPessoa: vpp, pagos, recebido: arredondar(pagos * vpp) };
  }));
});

// =====================================================================
// COBRANÇAS: mensagens, e-mail, WhatsApp, lembrete automático
// =====================================================================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const INTERVALO_EMAIL_MS = Number(process.env.INTERVALO_EMAIL_MS ?? 1000);
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const brl = (v) => Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/ /g, ' ');

function nomeMesExtenso(mes) {
  const [a, m] = mes.split('-').map(Number);
  const t = new Date(Date.UTC(a, m - 1, 1)).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return t.charAt(0).toUpperCase() + t.slice(1);
}

// Troca {nome}, {valor}, {mes}, {pix}, {quantidade} pelo valor real
function preencher(texto, vars) {
  return String(texto).replace(/\{(nome|valor|mes|pix|quantidade)\}/g, (_, k) => vars[k]);
}

function montarMensagens(pessoa, mes, cfg = lerConfig(), qtd = contarAtivos(mes)) {
  const vars = {
    nome: pessoa.nome,
    valor: brl(valorPorPessoa(qtd)),
    mes: nomeMesExtenso(mes),
    pix: cfg.pix.trim() || '(chave Pix não configurada)',
    quantidade: String(qtd),
  };
  return {
    vars,
    assunto: preencher(cfg.email_assunto, vars),
    emailTexto: preencher(cfg.email_texto, vars),
    whatsapp: preencher(cfg.whatsapp_texto, vars),
  };
}

function emailHtml(m) {
  const paragrafos = escHtml(m.emailTexto).replace(/\r?\n/g, '<br>');
  return `<!DOCTYPE html>
<html lang="pt-BR"><body style="margin:0;padding:0;background:#f2f2f2;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f2f2;padding:24px 12px;"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;overflow:hidden;">
      <tr><td style="background:#1db954;padding:20px 24px;color:#000000;font-size:20px;font-weight:bold;">🎵 Spotify Família</td></tr>
      <tr><td style="padding:24px;color:#222222;font-size:16px;line-height:1.5;">${paragrafos}</td></tr>
      <tr><td style="padding:0 24px 16px;" align="center">
        <div style="font-size:13px;color:#666666;">Sua parte em ${escHtml(m.vars.mes)}</div>
        <div style="font-size:36px;font-weight:bold;color:#169c46;margin-top:4px;">${escHtml(m.vars.valor)}</div>
      </td></tr>
      <tr><td style="padding:0 24px 28px;">
        <div style="background:#f2f2f2;border-radius:8px;padding:14px;text-align:center;">
          <div style="font-size:12px;color:#666666;margin-bottom:6px;">Chave Pix</div>
          <div style="font-family:Consolas,Menlo,monospace;font-size:17px;color:#000000;word-break:break-all;">${escHtml(m.vars.pix)}</div>
        </div>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

const emailTextoPuro = (m) => `${m.emailTexto}\n\nValor: ${m.vars.valor}\nPix: ${m.vars.pix}\n`;

function registrarEnvio(integranteId, mes, canal, tipo, status, erro = null) {
  db.prepare('INSERT INTO envios (integrante_id, mes, canal, tipo, status, erro) VALUES (?, ?, ?, ?, ?, ?)')
    .run(integranteId, mes, canal, tipo, status, erro);
}

// --- E-mail ---
// Dois jeitos de enviar: API do Brevo (HTTPS, funciona em hospedagens que bloqueiam SMTP) ou SMTP (Gmail)
const usaAppsScript = () => !!(process.env.EMAIL_APPS_SCRIPT_URL && process.env.EMAIL_APPS_SCRIPT_TOKEN);
const usaBrevo = () => !usaAppsScript() && !!process.env.BREVO_API_KEY;
const emailConfigurado = () =>
  usaAppsScript() || (!!process.env.EMAIL_USUARIO && (usaBrevo() || !!process.env.EMAIL_SENHA_APP));
const ERRO_EMAIL = 'Configure o e-mail no arquivo .env';

function criarTransporte() {
  const port = Number(process.env.EMAIL_PORT) || 465;
  return nodemailer.createTransport({
    host: process.env.EMAIL_HOST || 'smtp.gmail.com',
    port,
    secure: port === 465,
    auth: { user: process.env.EMAIL_USUARIO, pass: process.env.EMAIL_SENHA_APP },
    // prazos curtos: se a rede bloquear o SMTP, falha logo com mensagem em vez de travar
    connectionTimeout: 12000, greetingTimeout: 12000, socketTimeout: 20000,
  });
}

// Google Apps Script (grátis): o script do Google envia pelo Gmail de quem o publicou
async function enviarPeloAppsScript(pessoa, m) {
  const r = await fetch(process.env.EMAIL_APPS_SCRIPT_URL, {
    method: 'POST',
    redirect: 'follow',
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      token: process.env.EMAIL_APPS_SCRIPT_TOKEN,
      to: pessoa.email,
      subject: m.assunto,
      html: emailHtml(m),
      text: emailTextoPuro(m),
      senderName: process.env.EMAIL_NOME_REMETENTE || 'Spotify Família',
    }),
  });
  const texto = await r.text();
  let d = null;
  try { d = JSON.parse(texto); } catch {}
  if (!d) throw new Error('O Apps Script não respondeu como esperado (confira a implantação: acesso "Qualquer pessoa").');
  if (!d.ok) throw new Error(d.erro || 'Erro no Apps Script');
}

async function enviarPeloBrevo(pessoa, m) {
  const base = process.env.BREVO_API_BASE || 'https://api.brevo.com/v3';
  const r = await fetch(`${base}/smtp/email`, {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      sender: { name: process.env.EMAIL_NOME_REMETENTE || 'Spotify Família', email: process.env.EMAIL_USUARIO },
      to: [{ email: pessoa.email, name: pessoa.nome }],
      subject: m.assunto,
      htmlContent: emailHtml(m),
      textContent: emailTextoPuro(m),
    }),
  });
  if (!r.ok) {
    const d = await r.json().catch(() => ({}));
    throw new Error(d.message || `Erro ${r.status} do Brevo`);
  }
}

// Envia para várias pessoas, uma por vez, com intervalo entre elas
async function enviarEmails(pessoas, mes, tipo) {
  const transporte = usaBrevo() || usaAppsScript() ? null : criarTransporte();
  const cfg = lerConfig();
  const qtd = contarAtivos(mes);
  const resultados = [];
  for (let k = 0; k < pessoas.length; k++) {
    if (k > 0) await sleep(INTERVALO_EMAIL_MS);
    const p = pessoas[k];
    try {
      const m = montarMensagens(p, mes, cfg, qtd);
      if (usaBrevo() || usaAppsScript()) {
        await (usaAppsScript() ? enviarPeloAppsScript(p, m) : enviarPeloBrevo(p, m));
        registrarEnvio(p.id, mes, 'email', tipo, 'ok');
        resultados.push({ id: p.id, nome: p.nome, ok: true });
        continue;
      }
      const info = await transporte.sendMail({
        from: { name: process.env.EMAIL_NOME_REMETENTE || 'Spotify Família', address: process.env.EMAIL_USUARIO },
        to: p.email,
        subject: m.assunto,
        text: emailTextoPuro(m),
        html: emailHtml(m),
      });
      registrarEnvio(p.id, mes, 'email', tipo, 'ok');
      resultados.push({ id: p.id, nome: p.nome, ok: true, previa: nodemailer.getTestMessageUrl(info) || undefined });
    } catch (e) {
      registrarEnvio(p.id, mes, 'email', tipo, 'erro', e.message);
      resultados.push({ id: p.id, nome: p.nome, ok: false, erro: e.message });
    }
  }
  return resultados;
}

// --- WhatsApp ---
const whatsappModo = () => (process.env.WHATSAPP_MODO === 'cloud' ? 'cloud' : 'link');
const cloudConfigurado = () => !!(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_ID && process.env.WHATSAPP_TEMPLATE);

function telefoneWhatsApp(telefone) {
  const d = String(telefone).replace(/\D/g, '');
  return d.startsWith('55') && d.length >= 12 ? d : `55${d}`;
}
const linkWhatsApp = (telefone, texto) => `https://wa.me/${telefoneWhatsApp(telefone)}?text=${encodeURIComponent(texto)}`;

async function enviarWhatsAppCloud(pessoas, mes, tipo) {
  const base = process.env.WHATSAPP_API_BASE || 'https://graph.facebook.com/v21.0';
  const cfg = lerConfig();
  const qtd = contarAtivos(mes);
  const resultados = [];
  for (const p of pessoas) {
    try {
      const { vars } = montarMensagens(p, mes, cfg, qtd);
      const r = await fetch(`${base}/${encodeURIComponent(process.env.WHATSAPP_PHONE_ID)}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to: telefoneWhatsApp(p.telefone),
          type: 'template',
          template: {
            name: process.env.WHATSAPP_TEMPLATE,
            language: { code: process.env.WHATSAPP_IDIOMA || 'pt_BR' },
            components: [{ type: 'body', parameters: [vars.nome, vars.valor, vars.mes].map((text) => ({ type: 'text', text })) }],
          },
        }),
      });
      const dados = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(dados.error?.message || `Erro ${r.status} da API do WhatsApp`);
      registrarEnvio(p.id, mes, 'whatsapp', tipo, 'ok');
      resultados.push({ id: p.id, nome: p.nome, ok: true });
    } catch (e) {
      registrarEnvio(p.id, mes, 'whatsapp', tipo, 'erro', e.message);
      resultados.push({ id: p.id, nome: p.nome, ok: false, erro: e.message });
    }
  }
  return resultados;
}

// --- Seleção de pessoas (só quem está ativo no mês) ---
function pessoasDoMes(ids, mes) {
  if (!Array.isArray(ids) || !ids.length || ids.length > MAX_INTEGRANTES) return null;
  const lista = ids.map(Number);
  if (lista.some((n) => !Number.isInteger(n))) return null;
  const marcas = lista.map(() => '?').join(',');
  const achadas = db.prepare(
    `SELECT * FROM integrantes WHERE id IN (${marcas}) AND desde <= ? AND (ate IS NULL OR ate >= ?) ORDER BY id`
  ).all(...lista, mes, mes);
  return achadas.length === new Set(lista).size ? achadas : null;
}

function validarEnvio(req, res) {
  const { ids, mes } = req.body || {};
  if (!mesValido(mes)) { res.status(400).json({ erro: 'Mês inválido.' }); return null; }
  const pessoas = pessoasDoMes(ids, mes);
  if (!pessoas) { res.status(400).json({ erro: 'Selecione integrantes válidos que estejam no plano nesse mês.' }); return null; }
  return { pessoas, mes };
}

// --- Rotas: configurações ---
app.get('/api/configuracoes', (req, res) => {
  res.json({
    config: lerConfig(),
    emailConfigurado: emailConfigurado(),
    whatsappModo: whatsappModo(),
    whatsappCloudConfigurado: cloudConfigurado(),
  });
});

app.put('/api/configuracoes', (req, res) => {
  const b = req.body || {};
  const texto = (v, max) => (typeof v === 'string' && v.trim() && v.length <= max ? v : null);
  const dia = Number(b.lembrete_dia);
  const novo = {
    email_assunto: texto(b.email_assunto, 200),
    email_texto: texto(b.email_texto, 2000),
    whatsapp_texto: texto(b.whatsapp_texto, 2000),
    pix: typeof b.pix === 'string' && b.pix.length <= 200 ? b.pix.trim() : null,
    lembrete_dia: Number.isInteger(dia) && dia >= 1 && dia <= 28 ? String(dia) : null,
    lembrete_ativo: typeof b.lembrete_ativo === 'boolean' ? (b.lembrete_ativo ? '1' : '0') : null,
  };
  const nomes = {
    email_assunto: 'assunto do e-mail', email_texto: 'texto do e-mail', whatsapp_texto: 'texto do WhatsApp',
    pix: 'chave Pix', lembrete_dia: 'dia do lembrete (1 a 28)', lembrete_ativo: 'envio automático',
  };
  for (const [k, v] of Object.entries(novo)) {
    if (v === null) return res.status(400).json({ erro: `Valor inválido: ${nomes[k]}.` });
  }
  const gravar = db.prepare('INSERT INTO config (chave, valor) VALUES (?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor');
  for (const [k, v] of Object.entries(novo)) gravar.run(k, v);
  res.json({ ok: true, config: lerConfig() });
});

app.get('/api/envios', (req, res) => {
  res.json(db.prepare(`
    SELECT e.id, e.integrante_id, i.nome, e.mes, e.canal, e.tipo, e.status, e.erro, e.enviado_em
    FROM envios e LEFT JOIN integrantes i ON i.id = e.integrante_id
    ORDER BY e.id DESC LIMIT 30
  `).all());
});

// --- Rotas: prévia e envios ---
app.post('/api/previa', (req, res) => {
  const v = validarEnvio(req, res);
  if (!v) return;
  const cfg = lerConfig();
  const m = montarMensagens(v.pessoas[0], v.mes, cfg);
  res.json({
    nome: v.pessoas[0].nome, assunto: m.assunto, email: m.emailTexto, whatsapp: m.whatsapp,
    semPix: !cfg.pix.trim(),
  });
});

app.post('/api/enviar/email', async (req, res) => {
  const v = validarEnvio(req, res);
  if (!v) return;
  if (!emailConfigurado()) return res.status(400).json({ erro: ERRO_EMAIL });
  res.json({ resultados: await enviarEmails(v.pessoas, v.mes, 'manual') });
});

app.post('/api/enviar/whatsapp', async (req, res) => {
  const v = validarEnvio(req, res);
  if (!v) return;
  if (whatsappModo() !== 'cloud') {
    return res.status(400).json({ erro: 'O WhatsApp automático está desligado (WHATSAPP_MODO=link). Use os links.' });
  }
  if (!cloudConfigurado()) {
    return res.status(400).json({ erro: 'Configure o WhatsApp Cloud no arquivo .env (WHATSAPP_TOKEN, WHATSAPP_PHONE_ID, WHATSAPP_TEMPLATE).' });
  }
  res.json({ resultados: await enviarWhatsAppCloud(v.pessoas, v.mes, 'manual') });
});

// Modo "link": gera um link wa.me para cada pessoa
app.post('/api/whatsapp/links', (req, res) => {
  const v = validarEnvio(req, res);
  if (!v) return;
  const cfg = lerConfig();
  const qtd = contarAtivos(v.mes);
  res.json({
    links: v.pessoas.map((p) => {
      const mensagem = montarMensagens(p, v.mes, cfg, qtd).whatsapp;
      return { id: p.id, nome: p.nome, link: linkWhatsApp(p.telefone, mensagem) };
    }),
  });
});

// Modo "link": a pessoa clicou em "Abrir WhatsApp" → registra como enviado
app.post('/api/whatsapp/marcar', (req, res) => {
  const v = validarEnvio({ body: { ids: [req.body?.id], mes: req.body?.mes } }, res);
  if (!v) return;
  registrarEnvio(v.pessoas[0].id, v.mes, 'whatsapp', 'manual', 'ok');
  res.json({ ok: true });
});

// --- Lembrete automático (todo dia às 9h, fuso de Fortaleza) ---
const FUSO = 'America/Fortaleza';

function dataNoFuso(agora) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: FUSO, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(agora).map((x) => [x.type, x.value])
  );
  return { dia: Number(p.day), mes: `${p.year}-${p.month}` };
}

const jaEnviouAuto = (id, mes, canal) => !!db.prepare(
  "SELECT 1 FROM envios WHERE integrante_id=? AND mes=? AND canal=? AND tipo='automatico' AND status='ok'"
).get(id, mes, canal);

let lembreteRodando = false;
async function lembreteAutomatico(agora = new Date()) {
  if (lembreteRodando) return { pulado: 'já está rodando' };
  lembreteRodando = true;
  try {
    const cfg = lerConfig();
    if (cfg.lembrete_ativo !== '1') return { pulado: 'envio automático desligado' };
    const { dia, mes } = dataNoFuso(agora);
    if (dia !== Number(cfg.lembrete_dia)) return { pulado: 'hoje não é o dia do lembrete' };

    // ativos no mês e ainda pendentes
    const pendentes = db.prepare(`
      SELECT i.* FROM integrantes i
      WHERE i.desde <= ? AND (i.ate IS NULL OR i.ate >= ?)
        AND NOT EXISTS (SELECT 1 FROM pagamentos p WHERE p.integrante_id = i.id AND p.mes = ?)
      ORDER BY i.id
    `).all(mes, mes, mes);

    const resumo = { mes, email: [], whatsapp: [] };
    const paraEmail = pendentes.filter((p) => !jaEnviouAuto(p.id, mes, 'email'));
    if (paraEmail.length) {
      if (emailConfigurado()) resumo.email = await enviarEmails(paraEmail, mes, 'automatico');
      else console.warn('⚠️  Lembrete automático: ' + ERRO_EMAIL);
    }
    if (whatsappModo() === 'cloud' && cloudConfigurado()) {
      const paraZap = pendentes.filter((p) => !jaEnviouAuto(p.id, mes, 'whatsapp'));
      if (paraZap.length) resumo.whatsapp = await enviarWhatsAppCloud(paraZap, mes, 'automatico');
    }
    return resumo;
  } finally {
    lembreteRodando = false;
  }
}

if (require.main === module) {
  cron.schedule('0 9 * * *', () => {
    lembreteAutomatico().then((r) => console.log('Lembrete automático:', JSON.stringify(r)))
      .catch((e) => console.error('Erro no lembrete automático:', e.message));
  }, { timezone: FUSO });

  app.listen(PORTA, () => {
    console.log(`✅ Spotify Família rodando em http://localhost:${PORTA}`);
  });
}

module.exports = { app, db, lembreteAutomatico, montarMensagens, preencher, linkWhatsApp, lerConfig };
