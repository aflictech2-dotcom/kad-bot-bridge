const express = require('express');
const admin = require('firebase-admin');

// 1. Inicialização do Firebase Admin SDK
let serviceAccount;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  } else {
    serviceAccount = require('./serviceAccountKey.json');
  }

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount)
  });
  console.log('✅ Firebase Admin inicializado com sucesso.');
} catch (error) {
  console.error('❌ Erro crítico ao inicializar Firebase Admin:', error.message);
  process.exit(1);
}

const db = admin.firestore();
const app = express();
app.use(express.json({ limit: '50mb' }));

const EVOLUTION_API_URL = (process.env.EVOLUTION_API_URL || '').replace(/\/$/, '');
const EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY;
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || 'AtendKAD';

// Helpers para extração de dados da mensagem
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
  if (msg.stickerMessage) return 'figurinha';
  if (msg.audioMessage) return 'audio';
  if (msg.documentMessage) return 'documento';
  if (msg.videoMessage) return 'video';
  return 'texto';
}

function limparTelefone(rawJid) {
  if (!rawJid) return '';
  return String(rawJid).split('@')[0].replace(/\D/g, '');
}

// Busca a mídia decodificada em base64 na Evolution API
async function obterMidiaBase64(mensagemId) {
  if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY || !mensagemId) return null;
  try {
    const url = `${EVOLUTION_API_URL}/chat/getBase64FromMediaMessage/${encodeURIComponent(EVOLUTION_INSTANCE)}`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        apikey: EVOLUTION_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: {
          key: {
            id: mensagemId
          }
        },
        convertToMp4: false
      })
    });

    if (!resp.ok) {
      console.warn(`⚠️ Não foi possível obter base64 da mensagem ${mensagemId} (HTTP ${resp.status})`);
      return null;
    }

    const dados = await resp.json();
    if (dados && dados.base64 && dados.mimetype) {
      return `data:${dados.mimetype};base64,${dados.base64}`;
    }
  } catch (err) {
    console.error(`❌ Erro ao buscar mídia da mensagem ${mensagemId}:`, err.message);
  }
  return null;
}

// 2. Health check
app.get('/', (req, res) => {
  res.send('Ponte kad-bot-bridge (Evolution API <-> Firestore) ativa e operante.');
});

// 3. Webhook recebido da Evolution API
app.post('/webhook', async (req, res) => {
  res.status(200).json({ received: true });

  try {
    const body = req.body;
    const event = body.event || body.type;

    if (event !== 'messages.upsert' && event !== 'MESSAGES_UPSERT') {
      return;
    }

    const data = body.data;
    if (!data) return;

    const key = data.key || {};
    const message = data.message;
    if (!message) return;

    const rawRemoteJid = key.remoteJid || '';
    const isGroup = rawRemoteJid.endsWith('@g.us');

    let conversaId;
    if (isGroup) {
      conversaId = rawRemoteJid;
    } else {
      let numero = limparTelefone(rawRemoteJid);
      if (rawRemoteJid.endsWith('@lid') || numero.length > 13) {
        const alt = limparTelefone(key.remoteJidAlt || data.remoteJidAlt);
        if (alt && alt.length >= 10 && alt.length <= 13) {
          numero = alt;
        }
      }
      conversaId = numero;
    }

    if (!conversaId) return;

    const mensagemId = key.id || `msg_${Date.now()}`;
    const tipo = extrairTipo(message);
    const texto = extrairTexto(message);

    // Se for mídia, tenta buscar o base64 para exibir na ferramenta
    let midiaUrl = null;
    if (['imagem', 'figurinha', 'audio', 'documento', 'video'].includes(tipo)) {
      midiaUrl = await obterMidiaBase64(mensagemId);
    }

    const textoResumo = texto || (tipo === 'texto' ? '' : `[${tipo}]`);

    // ========================================================
    // CASO A: Mensagem enviada pelo celular ou pelo próprio bot
    // ========================================================
    if (key.fromMe === true) {
      if (!texto && tipo === 'texto') return;

      console.log(`📱 [Saída/Celular] ${conversaId} (${tipo}): "${textoResumo}"`);

      const payloadMsg = {
        direcao: 'saida',
        origem: 'recepcao',
        tipo,
        texto: textoResumo,
        enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
        status: 'enviada'
      };
      if (midiaUrl) payloadMsg.midiaUrl = midiaUrl;

      await db
        .collection('conversas')
        .doc(conversaId)
        .collection('mensagens')
        .doc(mensagemId)
        .set(payloadMsg, { merge: true });

      await db
        .collection('conversas')
        .doc(conversaId)
        .set(
          {
            ultimaMensagem: textoResumo,
            ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
            ultimaDirecao: 'saida'
          },
          { merge: true }
        );

      return;
    }

    // ========================================================
    // CASO B: Mensagem de entrada (Paciente ou Grupo)
    // ========================================================
    const pushName = isGroup
      ? data.pushName || 'Grupo'
      : data.pushName || 'Paciente';

    console.log(`📩 [Entrada] ${conversaId} (${tipo}): "${textoResumo}"`);

    const payloadEntrada = {
      direcao: 'entrada',
      origem: isGroup ? 'grupo' : 'paciente',
      tipo,
      texto: textoResumo,
      enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
      status: 'entregue'
    };
    if (midiaUrl) payloadEntrada.midiaUrl = midiaUrl;

    await db
      .collection('conversas')
      .doc(conversaId)
      .collection('mensagens')
      .doc(mensagemId)
      .set(payloadEntrada, { merge: true });

    const conversaRef = db.collection('conversas').doc(conversaId);
    const conversaSnap = await conversaRef.get();

    if (!conversaSnap.exists) {
      await conversaRef.set({
        telefone: conversaId,
        nome: pushName,
        etapaFunil: isGroup ? 'Grupo' : 'Primeiro Contato',
        modo: isGroup ? 'humano' : 'ia',
        ultimaMensagem: textoResumo,
        ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
        ultimaDirecao: 'entrada',
        criadoEm: admin.firestore.FieldValue.serverTimestamp(),
        isGroup: isGroup
      });
    } else {
      const updateData = {
        ultimaMensagem: textoResumo,
        ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
        ultimaDirecao: 'entrada'
      };
      if (isGroup) {
        updateData.modo = 'humano';
      }
      await conversaRef.update(updateData);
    }
  } catch (error) {
    console.error('❌ Erro ao processar webhook:', error);
  }
});

// 4. Escuta da fila_envio (Mensagens saindo do CRM para o WhatsApp)
function iniciarFilaEnvio() {
  console.log('🔄 Escutando fila_envio...');

  db.collection('fila_envio')
    .where('status', '==', 'pendente')
    .onSnapshot(snapshot => {
      snapshot.docChanges().forEach(async change => {
        if (change.type === 'added') {
          const doc = change.doc;
          const dados = doc.data();
          const docId = doc.id;

          console.log(`📤 Processando envio ${docId} para ${dados.telefone}...`);

          try {
            await doc.ref.update({ status: 'processando' });

            if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) {
              throw new Error('Variáveis EVOLUTION_API_URL ou EVOLUTION_API_KEY não configuradas no Railway.');
            }

            const rawTel = dados.telefone || '';
            const isGroup = rawTel.endsWith('@g.us');
            const destinationNumber = isGroup ? rawTel : rawTel.replace(/\D/g, '');

            const response = await fetch(
              `${EVOLUTION_API_URL}/message/sendText/${encodeURIComponent(EVOLUTION_INSTANCE)}`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  apikey: EVOLUTION_API_KEY
                },
                body: JSON.stringify({
                  number: destinationNumber,
                  text: dados.texto,
                  linkPreview: false
                })
              }
            );

            if (!response.ok) {
              const errBody = await response.text();
              throw new Error(`Erro Evolution API (status ${response.status}): ${errBody}`);
            }

            const resData = await response.json();
            const evolutionMsgId = resData?.key?.id || `msg_${Date.now()}`;

            await doc.ref.update({
              status: 'enviado',
              enviadoEm: admin.firestore.FieldValue.serverTimestamp()
            });

            // Grava na subcoleção de mensagens da conversa
            await db
              .collection('conversas')
              .doc(dados.telefone)
              .collection('mensagens')
              .doc(evolutionMsgId)
              .set({
                texto: dados.texto,
                direcao: 'saida',
                origem: 'recepcao',
                tipo: 'texto',
                enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
                status: 'enviada'
              });

            // Atualiza resumo da conversa
            await db
              .collection('conversas')
              .doc(dados.telefone)
              .set(
                {
                  ultimaMensagem: dados.texto,
                  ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
                  ultimaDirecao: 'saida'
                },
                { merge: true }
              );

            console.log(`✅ Mensagem ${docId} enviada com sucesso para ${dados.telefone}`);
          } catch (err) {
            console.error(`❌ Falha ao enviar mensagem ${docId}:`, err.message);
            await doc.ref.update({
              status: 'erro',
              erro: err.message,
              tentativas: admin.firestore.FieldValue.increment(1)
            });
          }
        }
      });
    }, error => {
      console.error('❌ Erro no listener da fila_envio:', error.message);
      setTimeout(iniciarFilaEnvio, 5000);
    });
}

iniciarFilaEnvio();

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`🚀 kad-bot-bridge rodando na porta ${PORT}`);
});
