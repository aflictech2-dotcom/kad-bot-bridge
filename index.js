/**
 * kad-bot-bridge - Ponte entre Evolution API e Firebase Firestore (KAD Odontologia)
 * Inclui: mensagens do celular físico, suporte a @lid e mensagens de grupos (@g.us).
 */

const express = require('express');
const admin = require('firebase-admin');

// 1. Inicialização do Firebase Admin
try {
  let serviceAccount;
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
    serviceAccount = raw.startsWith('{') ? JSON.parse(raw) : require(raw);
  } else {
    serviceAccount = require('./serviceAccountKey.json');
  }

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
  console.log('✅ Firebase Admin inicializado com sucesso.');
} catch (err) {
  console.error('❌ Erro crítico ao inicializar Firebase:', err.message);
  process.exit(1);
}

const db = admin.firestore();

// 2. Configurações da Evolution API
const EVOLUTION_API_URL = (process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY;
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || 'AtendKAD';

const app = express();
app.use(express.json({ limit: '10mb' }));

app.get('/', (req, res) => {
  res.json({ status: 'online', service: 'kad-bot-bridge', instance: EVOLUTION_INSTANCE });
});

// Helper: Extrai identificador da conversa (telefone de paciente ou ID de grupo @g.us)
function extrairIdConversa(key) {
  if (!key) return null;
  const remote = key.remoteJid || '';
  const alt = key.remoteJidAlt || '';

  // Ignora apenas status/stories
  if (remote === 'status@broadcast') return null;

  // Se for grupo, mantém o ID completo do grupo
  if (remote.endsWith('@g.us')) {
    return remote;
  }

  // Conversa individual de paciente (trata @lid)
  let alvo = remote;
  if (remote.endsWith('@lid') && alt.endsWith('@s.whatsapp.net')) {
    alvo = alt;
  } else if (!remote.endsWith('@s.whatsapp.net') && alt) {
    alvo = alt;
  }

  const digitos = alvo.split('@')[0].replace(/\D/g, '');
  return digitos.length >= 10 ? digitos : null;
}

function extrairTexto(msg) {
  if (!msg) return '';
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    msg.documentMessage?.caption ||
    ''
  ).trim();
}

function extrairTipo(msg) {
  if (!msg) return 'texto';
  if (msg.imageMessage) return 'imagem';
  if (msg.audioMessage) return 'audio';
  if (msg.documentMessage) return 'documento';
  if (msg.videoMessage) return 'video';
  return 'texto';
}

// 3. Webhook recebido da Evolution API
app.post('/webhook', async (req, res) => {
  res.status(200).json({ received: true });

  try {
    const body = req.body;
    const event = body.event || body.type;

    if (event !== 'messages.upsert' && event !== 'MESSAGES_UPSERT') {
      return;
    }

    const data = body.data || body;
    const key = data.key;
    if (!key) return;

    const conversaId = extrairIdConversa(key);
    if (!conversaId) return;

    const ehGrupo = conversaId.endsWith('@g.us');
    const msg = data.message;
    const texto = extrairTexto(msg);
    const tipo = extrairTipo(msg);
    const mensagemId = key.id || `${Date.now()}`;
    const pushName = data.pushName || '';

    // ========================================================
    // CASO A: Mensagem enviada pelo celular ou pelo próprio bot
    // ========================================================
    if (key.fromMe === true) {
      if (!texto && tipo === 'texto') return;

      console.log(`📱 [Saída/Celular] ${conversaId}: "${texto || tipo}"`);

      await db
        .collection('conversas')
        .doc(conversaId)
        .collection('mensagens')
        .doc(mensagemId)
        .set(
          {
            direcao: 'saida',
            origem: 'recepcao',
            tipo,
            texto: texto || `[${tipo}]`,
            enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
            status: 'enviada'
          },
          { merge: true }
        );

      await db
        .collection('conversas')
        .doc(conversaId)
        .set(
          {
            ultimaMensagem: texto || `[${tipo}]`,
            ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
            ultimaDirecao: 'saida'
          },
          { merge: true }
        );

      return;
    }

    // ========================================================
    // CASO B: Mensagem recebida (paciente ou membro de grupo)
    // ========================================================
    console.log(`📩 [Entrada] ${conversaId} (${pushName}): "${texto || tipo}"`);

    await db
      .collection('conversas')
      .doc(conversaId)
      .collection('mensagens')
      .doc(mensagemId)
      .set(
        {
          direcao: 'entrada',
          origem: 'paciente',
          tipo,
          texto: texto || `[${tipo}]`,
          autorNome: pushName || '',
          enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
          status: 'entregue'
        },
        { merge: true }
      );

    const conversaRef = db.collection('conversas').doc(conversaId);
    const docConversa = await conversaRef.get();

    const dadosAtualizacao = {
      ultimaMensagem: texto || `[${tipo}]`,
      ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
      ultimaDirecao: 'entrada',
      naoLidas: admin.firestore.FieldValue.increment(1),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    };

    if (!docConversa.exists) {
      // Grupos ficam sempre em modo humano para o robô não responder no grupo
      dadosAtualizacao.modo = ehGrupo ? 'humano' : 'robo';
      dadosAtualizacao.etapa = 'novo';
      dadosAtualizacao.etiquetas = ehGrupo ? ['Grupo'] : [];
      dadosAtualizacao.nome = ehGrupo ? 'Grupo WhatsApp' : pushName || conversaId;
      dadosAtualizacao.criadoEm = admin.firestore.FieldValue.serverTimestamp();
    }

    await conversaRef.set(dadosAtualizacao, { merge: true });

  } catch (err) {
    console.error('❌ Erro no webhook:', err);
  }
});

// 4. Escuta da fila de envio do CRM
function iniciarFilaEnvio() {
  console.log('🔄 Escutando fila_envio...');

  db.collection('fila_envio')
    .where('status', '==', 'pendente')
    .onSnapshot((snapshot) => {
      snapshot.docChanges().forEach(async (change) => {
        if (change.type !== 'added' && change.type !== 'modified') return;

        const doc = change.doc;
        const dados = doc.data();
        const filaId = doc.id;

        // Se for grupo (@g.us), preserva o ID; se for telefone, limpa caracteres
        const destino = (dados.telefone || '').trim();
        const numero = destino.endsWith('@g.us') ? destino : destino.replace(/\D/g, '');
        const texto = (dados.texto || '').trim();

        if (!numero || !texto) {
          await doc.ref.update({ status: 'erro', erro: 'Destino ou texto inválido' });
          return;
        }

        try {
          console.log(`📤 Enviando da fila para ${numero}...`);

          const resp = await fetch(`${EVOLUTION_API_URL}/message/sendText/${encodeURIComponent(EVOLUTION_INSTANCE)}`, {
            method: 'POST',
            headers: {
              apikey: EVOLUTION_API_KEY,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              number: numero,
              text: texto
            })
          });

          if (!resp.ok) {
            const erroJson = await resp.text();
            throw new Error(`Evolution status ${resp.status}: ${erroJson}`);
          }

          const retorno = await resp.json();
          const wppId = retorno?.key?.id || filaId;

          await doc.ref.update({
            status: 'enviada',
            enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
            mensagemId: wppId
          });

          await db
            .collection('conversas')
            .doc(numero)
            .collection('mensagens')
            .doc(wppId)
            .set({
              direcao: 'saida',
              origem: 'recepcao',
              tipo: 'texto',
              texto,
              atendenteId: dados.atendenteId || '',
              autorNome: dados.atendenteNome || '',
              enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
              status: 'enviada'
            });

          await db
            .collection('conversas')
            .doc(numero)
            .set(
              {
                ultimaMensagem: texto,
                ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
                ultimaDirecao: 'saida'
              },
              { merge: true }
            );

          console.log(`✅ Fila [${filaId}] enviada com sucesso para ${numero}.`);
        } catch (envioErr) {
          console.error(`❌ Falha ao enviar fila [${filaId}]:`, envioErr.message);
          await doc.ref.update({
            status: 'erro',
            erro: envioErr.message,
            tentadoEm: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      });
    }, (err) => {
      console.error('❌ Erro na fila_envio:', err.message);
      setTimeout(iniciarFilaEnvio, 5000);
    });
}

iniciarFilaEnvio();

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`🚀 kad-bot-bridge rodando na porta ${PORT}`);
});
