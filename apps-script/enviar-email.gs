// Mini-servidor de e-mail que roda de graça no Google (Apps Script).
// O site chama este endereço por HTTPS e o e-mail sai do SEU Gmail.
// Passo a passo: veja o README (seção "E-mail grátis pelo Apps Script").

const TOKEN = 'COLE_AQUI_O_TOKEN'; // o mesmo valor de EMAIL_APPS_SCRIPT_TOKEN no site

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (d.token !== TOKEN) return resposta({ ok: false, erro: 'Token inválido.' });
    if (!d.to || !d.subject) return resposta({ ok: false, erro: 'Faltou destinatário ou assunto.' });
    MailApp.sendEmail({
      to: d.to,
      subject: d.subject,
      body: d.text || '',
      htmlBody: d.html || undefined,
      name: d.senderName || 'Spotify Família',
    });
    return resposta({ ok: true });
  } catch (err) {
    return resposta({ ok: false, erro: String(err && err.message ? err.message : err) });
  }
}

function resposta(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
