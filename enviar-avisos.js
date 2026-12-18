// Robô de avisos do Painel Geral de Controle
// Roda no GitHub a cada ~5 minutos: lê os compromissos de hoje e amanhã no Firestore
// e manda a notificação para o celular de quem participa (João e/ou Julia).

let admin; // carregado só ao rodar de verdade

const SITE = 'https://monumental-choux-07e0cb.netlify.app/';
const PAIS = ['João', 'Julia'];
const FUSO = '-03:00';                 // horário de Brasília (sem horário de verão)
const ATRASO_MAXIMO_MIN = 120;         // se o robô atrasar mais que isso, não manda aviso velho
const ANTECIPA_SEG = 150;              // o robô roda a cada 5 min: manda até 2,5 min antes para ficar no horário mais próximo

function hojeEmBrasilia(agoraMs) {
  return new Date(agoraMs - 3 * 3600 * 1000).toISOString().slice(0, 10);
}
function somaDias(iso, n) {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// Lista de avisos do compromisso (igual ao painel):
// '7h' = às 7h do dia; números = minutos antes ('0','15','30','60','120','1440').
// Antigos: campo 'aviso' (um só) ou, sem nada, 1 h antes se tiver horário.
function avisosDe(a) {
  if (Array.isArray(a.avisos)) return a.avisos.map(String);
  if (typeof a.aviso === 'number') return a.aviso < 0 ? [] : [String(a.aviso)];
  return a.hora ? ['60'] : [];
}

// Para quem vai o aviso
function destinatarios(quem) {
  if (!Array.isArray(quem) || quem.length === 0) return ['João']; // antigos são do João
  if (quem.includes('Todos')) return PAIS;
  const pais = quem.filter(n => PAIS.includes(n));
  return pais.length ? pais : PAIS; // só as crianças → avisa os dois
}

// Quando um aviso deve sair (em milissegundos)
function momentoDoAviso(a, av) {
  if (!a.data) return null;
  if (av === '7h') return new Date(`${a.data}T07:00:00${FUSO}`).getTime();
  const min = /^\d+$/.test(av) ? parseInt(av, 10) : NaN;
  if (isNaN(min)) return null;
  if (a.hora) return new Date(`${a.data}T${a.hora}:00${FUSO}`).getTime() - min * 60000;
  // sem horário: 7h do dia, ou 19h da véspera se for "1 dia antes"
  if (min >= 1440) return new Date(`${somaDias(a.data, -1)}T19:00:00${FUSO}`).getTime();
  return new Date(`${a.data}T07:00:00${FUSO}`).getTime();
}

function textoDoAviso(a, hojeISO, av) {
  const dia = a.data === hojeISO ? 'Hoje' : a.data === somaDias(hojeISO, 1) ? 'Amanhã' : a.data.split('-').reverse().join('/');
  let quando = a.hora ? `${dia} às ${a.hora}` : `${dia} (sem horário)`;
  const min = /^\d+$/.test(av) ? parseInt(av, 10) : NaN; // '7h' não é "minutos antes"
  if (a.hora && min > 0 && min < 1440) quando += min >= 60 ? ` · em ${min / 60} h` : ` · em ${min} min`;
  if (a.hora && av === '0') quando = `Agora · ${a.hora}`;
  const quem = Array.isArray(a.quem) && a.quem.length ? ` · ${a.quem.join(', ')}` : '';
  return { title: `📅 ${a.titulo || 'Compromisso'}`, body: `${quando}${quem}${a.descricao ? '\n' + a.descricao : ''}` };
}

// Decide o que enviar (separado para poder testar sem Firebase).
// Se vários avisos do mesmo compromisso estiverem vencidos ao mesmo tempo, manda só um (o mais recente).
function escolherAvisos(compromissos, agoraMs) {
  const hoje = hojeEmBrasilia(agoraMs);
  const saida = [];
  for (const a of compromissos) {
    if (a.concluida === true || a.status === 'concluida' || a.status === 'entregue') continue;
    const enviados = new Set(Array.isArray(a.avisosEnviados) ? a.avisosEnviados : []);
    if (a.avisoEnviado) enviados.add(a.avisoEnviado); // formato da versão anterior
    const vencidos = [];
    for (const av of avisosDe(a)) {
      const alvo = momentoDoAviso(a, av);
      if (alvo === null || agoraMs + ANTECIPA_SEG * 1000 < alvo) continue; // ainda não é hora
      if (agoraMs - alvo > ATRASO_MAXIMO_MIN * 60000) continue;       // passou demais
      const chave = `${a.data} ${a.hora || ''} ${av}`;
      if (enviados.has(chave)) continue;                              // já avisado
      vencidos.push({ av, alvo, chave });
    }
    if (!vencidos.length) continue;
    vencidos.sort((x, y) => y.alvo - x.alvo);
    const av = vencidos[0].av;
    saida.push({ a, chaves: vencidos.map(v => v.chave), pessoas: destinatarios(a.quem), ...textoDoAviso(a, hoje, av) });
  }
  return saida;
}

async function main() {
  admin = require('firebase-admin');
  const conta = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!conta) throw new Error('Falta o segredo FIREBASE_SERVICE_ACCOUNT no GitHub.');
  admin.initializeApp({ credential: admin.credential.cert(JSON.parse(conta)) });
  const db = admin.firestore();
  const fcm = admin.messaging();
  const agora = Date.now();
  const hoje = hojeEmBrasilia(agora);

  const tokens = (await db.collection('push_tokens').get()).docs.map(d => ({ id: d.id, ...d.data() }));
  console.log(`Aparelhos cadastrados: ${tokens.map(t => `${t.pessoa} (${t.aparelho || '?'})`).join(', ') || 'nenhum'}`);
  if (!tokens.length) return;

  let envios = [];
  if (process.env.TESTE === 'sim') {
    envios = [{ teste: true, pessoas: PAIS, title: '🔔 Teste do painel', body: 'Se você está vendo isto, os avisos estão funcionando!' }];
  } else {
    const snap = await db.collection('activities').where('data', 'in', [hoje, somaDias(hoje, 1)]).get();
    envios = escolherAvisos(snap.docs.map(d => ({ id: d.id, ...d.data() })), agora);
  }
  console.log(`Avisos para enviar agora: ${envios.length}`);

  const invalidos = new Set();
  for (const e of envios) {
    const alvos = tokens.filter(t => e.pessoas.includes(t.pessoa));
    if (alvos.length) {
      const r = await fcm.sendEachForMulticast({
        tokens: alvos.map(t => t.token),
        webpush: {
          headers: { Urgency: 'high', TTL: '7200' },
          notification: { title: e.title, body: e.body, icon: SITE + 'icon-192.png', badge: SITE + 'icon-192.png', tag: e.teste ? 'teste' : e.a.id },
          fcmOptions: { link: SITE }
        }
      });
      r.responses.forEach((resp, i) => {
        if (!resp.success) {
          const cod = resp.error && resp.error.code;
          console.log(`  falhou para ${alvos[i].pessoa}: ${cod}`);
          if (['messaging/registration-token-not-registered', 'messaging/invalid-registration-token', 'messaging/invalid-argument'].includes(cod)) invalidos.add(alvos[i].id);
        }
      });
      console.log(`- ${e.title} → ${e.pessoas.join(' e ')}: ${r.successCount} enviado(s)`);
    }
    if (!e.teste) await db.collection('activities').doc(e.a.id).update({ avisosEnviados: admin.firestore.FieldValue.arrayUnion(...e.chaves) });
  }
  for (const id of invalidos) await db.collection('push_tokens').doc(id).delete(); // aparelho que desinstalou/desativou
}

if (require.main === module) {
  main().catch(err => { console.error('Erro:', err.message); process.exit(1); });
}
module.exports = { escolherAvisos, momentoDoAviso, destinatarios, avisosDe, hojeEmBrasilia, textoDoAviso };
