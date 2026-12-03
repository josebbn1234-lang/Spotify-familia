# Spotify Família — Controle de Pagamentos

Sistema para controlar mês a mês quem pagou a sua parte do plano Spotify Família (R$ 42,00, até 6 integrantes).

## O que tem
- **Login** verificado no servidor (usuário e senha ficam só no `.env`)
- **Divisão automática:** cada um paga R$ 42,00 ÷ número de integrantes ativos no mês (1 = 42,00 · 2 = 21,00 · 3 = 14,00 · 4 = 10,50 · 5 = 8,40 · 6 = 7,00)
- Cada integrante tem mês de entrada (`desde`) e de saída (`ate`); meses passados não mudam quando alguém entra ou sai
- Escolha do mês e botão "Marcar pago" para cada pessoa
- Resumo: valor do plano, quanto cada um paga, recebido e falta receber
- Histórico dos últimos 12 meses com pagamento
- Editar integrante, "Saiu a partir deste mês" ou "Apagar de vez"
- **Cobranças** por e-mail (automático) e WhatsApp, para quem você selecionar, com textos editáveis (⚙ Configurações)
- **Lembrete automático** por e-mail, todo dia às 9h (Fortaleza), no dia do mês que você escolher
- Histórico de envios (ícones ✉ 💬 ao lado de cada pessoa e os últimos 30 na tela de Configurações)

## Tecnologias
- **Front:** HTML + CSS + JavaScript (pasta `public/`)
- **Back:** Node.js + Express (`server.js`)
- **Banco:** SQLite nativo do Node (arquivo `spotify.db`, criado sozinho; bancos antigos são migrados sem perder dados)

## Como rodar
Precisa do **Node.js 22.5 ou mais novo** (`node -v` para conferir).

```bash
cd spotify-familia
npm install
cp .env.example .env     # depois edite o .env com seu usuário e senha
npm start
```

Abra no navegador: http://localhost:3000

### Arquivo `.env`
```
# Login do sistema
LOGIN_USUARIO=seu_usuario
LOGIN_SENHA=sua_senha_aqui

# E-mail (Gmail com "senha de app" — veja o README)
EMAIL_USUARIO=seuemail@gmail.com
EMAIL_SENHA_APP=senha_de_app_de_16_letras
EMAIL_NOME_REMETENTE=Spotify Família

# WhatsApp: "link" (padrão, grátis, você clica para enviar) ou "cloud" (API oficial da Meta)
WHATSAPP_MODO=link
# Só para o modo cloud:
WHATSAPP_TOKEN=
WHATSAPP_PHONE_ID=
WHATSAPP_TEMPLATE=
WHATSAPP_IDIOMA=pt_BR
```
O modelo completo está em `.env.example`.
O `.env` não vai para o Git (está no `.gitignore`, junto com `node_modules` e `spotify.db`). Se faltar usuário ou senha, o servidor não sobe.

### Cobranças: como usar
1. Abra **⚙ Configurações** e preencha a chave Pix, os textos e (se quiser) ligue o envio automático.
2. Marque as pessoas na lista (há "Selecionar todos" e "Selecionar pendentes"). Aparece uma barra embaixo com **Enviar e-mail**, **Enviar WhatsApp** e **Limpar**.
3. O sistema mostra a prévia da mensagem do primeiro selecionado antes de enviar.

Variáveis nos textos: `{nome}`, `{valor}`, `{mes}`, `{pix}`, `{quantidade}`.

### E-mail (Gmail)
Coloque no `.env`: `EMAIL_USUARIO`, `EMAIL_SENHA_APP`, `EMAIL_NOME_REMETENTE`. Sem isso, o envio responde "Configure o e-mail no arquivo .env".

Como criar a **senha de app** do Gmail:
1. Entre em https://myaccount.google.com/security e ative a **Verificação em duas etapas** (obrigatória).
2. Depois acesse https://myaccount.google.com/apppasswords (ou busque "Senhas de app" na sua conta Google).
3. Dê um nome (ex.: "Spotify Família") e clique em **Criar**.
4. O Google mostra uma senha de 16 letras. Copie (sem os espaços) para `EMAIL_SENHA_APP` no `.env`. Ela só aparece uma vez.
5. Reinicie o servidor (`npm start`).

Não use a senha normal da conta: só a senha de app funciona. Os e-mails saem um por vez, com 1 segundo de intervalo. (Opcional, para testes: `EMAIL_HOST` e `EMAIL_PORT` trocam o servidor SMTP; por padrão é o `smtp.gmail.com`.)

#### E-mail grátis pelo Apps Script (recomendado em hospedagem que bloqueia SMTP)
O Railway bloqueia o SMTP do Gmail (`Connection timeout`). Este jeito usa um mini-script do Google, grátis, e o e-mail sai do seu Gmail (limite do Gmail comum: cerca de 100 e-mails por dia):
1. Entre em https://script.google.com com o Gmail remetente e clique em **Novo projeto**.
2. Apague o código que vem e cole o conteúdo de `apps-script/enviar-email.gs`. Troque `COLE_AQUI_O_TOKEN` por uma senha longa que você inventar.
3. Clique em **Implantar → Nova implantação → Tipo: App da Web**. Em "Executar como" deixe **Eu**; em "Quem pode acessar" escolha **Qualquer pessoa**. Clique em Implantar e autorize o acesso ao Gmail quando o Google pedir ("Avançado → Acessar ... (não seguro)" é normal, o script é seu).
4. Copie a **URL do app da Web** (termina em `/exec`).
5. No site (variáveis do Railway) ou no `.env`, defina `EMAIL_APPS_SCRIPT_URL` (a URL) e `EMAIL_APPS_SCRIPT_TOKEN` (o mesmo token do script). Quando essas duas existem, elas têm prioridade sobre Brevo e SMTP.

#### Alternativa: Brevo (API)
Se preferir, o Brevo também funciona (pode exigir plano pago conforme a conta). Veja abaixo.

#### Hospedagem que bloqueia SMTP (Railway, por exemplo)
Se o envio der `Connection timeout`, a plataforma está bloqueando o SMTP do Gmail. Use a API do Brevo (HTTPS, plano grátis):
1. Crie uma conta em https://www.brevo.com e, em **Senders, Domains & Dedicated IPs → Senders**, adicione e confirme o e-mail remetente (o mesmo de `EMAIL_USUARIO`).
2. Em **SMTP & API → API Keys**, gere uma chave e coloque em `BREVO_API_KEY`.
3. Com `BREVO_API_KEY` definida, o sistema envia pelo Brevo e `EMAIL_SENHA_APP` não é mais necessário.

### WhatsApp (`WHATSAPP_MODO` no `.env`)
**Modo `link` (padrão, grátis):** o sistema gera um link `wa.me` com a mensagem pronta para cada pessoa. Você toca em "Abrir WhatsApp", o WhatsApp abre com o texto e você aperta enviar. Ao tocar, a pessoa fica marcada como enviada (✓).

**Modo `cloud` (API oficial da Meta, desligado por padrão):** envia sozinho, sem você abrir nada. Exige:
- uma conta **WhatsApp Business** na Meta (WhatsApp Business Platform / Cloud API);
- um **template de mensagem aprovado** pela Meta, com 3 variáveis no corpo, nesta ordem: `{{1}}` nome, `{{2}}` valor, `{{3}}` mês;
- no `.env`: `WHATSAPP_MODO=cloud`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_ID`, `WHATSAPP_TEMPLATE` (nome do template) e `WHATSAPP_IDIOMA=pt_BR`.

**Cada mensagem enviada por esse modo é cobrada pela Meta.** Neste modo, o texto enviado é o do template aprovado (o texto de WhatsApp das Configurações só vale no modo `link`). O projeto não usa bibliotecas não oficiais (whatsapp-web.js, Baileys etc.), porque elas podem levar ao banimento do número.

### Lembrete automático
Todo dia às 9h (fuso `America/Fortaleza`), se hoje é o dia configurado e o envio automático está ligado, o sistema manda e-mail para os integrantes **ativos e pendentes** do mês (e WhatsApp também, no modo `cloud`). Nunca envia dois lembretes automáticos para a mesma pessoa no mesmo mês. O servidor precisa estar ligado às 9h para o lembrete sair.

### Segurança do login
- Senha comparada com `crypto.timingSafeEqual`
- Sessão: token aleatório guardado na memória do servidor, enviado em cookie `httpOnly`, `sameSite=lax`, 7 dias (reiniciar o servidor desloga todo mundo)
- Depois de 5 erros seguidos do mesmo IP, bloqueio de 1 minuto
- Todas as rotas `/api/*` retornam 401 sem login, exceto `/api/login` e `/api/sessao`

## Rotas da API
Todas exigem login, menos `login` e `sessao`. Os meses usam o formato `AAAA-MM`.

| Método | Rota | O que faz |
|---|---|---|
| POST | /api/login | `{ usuario, senha }` — entra (401 se errado, 429 se muitas tentativas) |
| POST | /api/logout | Sai e limpa o cookie |
| GET | /api/sessao | `{ logado, usuario }` |
| GET | /api/mes/:mes | `{ mes, quantidade, valorPorPessoa, valorPlano, integrantes, sairam }` — ativos no mês (com `pago_em` ou null) e quem saiu no mês anterior |
| POST | /api/integrantes | `{ nome, email, telefone, mes }` — adiciona a partir do mês (máx. 6 ativos) |
| PUT | /api/integrantes/:id | `{ nome, email, telefone }` — edita os dados |
| POST | /api/integrantes/:id/sair | `{ mes }` — sai a partir do mês (se entrou nesse mês, é apagado) e apaga os pagamentos dele daí em diante |
| DELETE | /api/integrantes/:id | Apaga de vez, com todos os pagamentos |
| POST | /api/pagamentos | Marca pago `{ integranteId, mes }` (a pessoa precisa estar ativa no mês) |
| DELETE | /api/pagamentos | Desmarca pagamento `{ integranteId, mes }` |
| GET | /api/configuracoes | Textos, Pix, dia/ligado do lembrete, e se e-mail/WhatsApp estão configurados |
| PUT | /api/configuracoes | Salva `{ pix, email_assunto, email_texto, whatsapp_texto, lembrete_dia, lembrete_ativo }` |
| GET | /api/envios | Últimos 30 envios |
| POST | /api/previa | `{ ids, mes }` — mensagens preenchidas para o primeiro selecionado |
| POST | /api/enviar/email | `{ ids, mes }` — envia um por um e devolve `ok/erro` de cada |
| POST | /api/enviar/whatsapp | `{ ids, mes }` — só no modo `cloud` (API da Meta) |
| POST | /api/whatsapp/links | `{ ids, mes }` — links `wa.me` (modo `link`) |
| POST | /api/whatsapp/marcar | `{ id, mes }` — registra que o link foi aberto |
| GET | /api/historico | Últimos 12 meses com pagamento: `mes, integrantes, valorPorPessoa, pagos, recebido` |
