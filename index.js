/**
 * kad-bot-bridge - Ponte entre Evolution API e Firebase Firestore (KAD Odontologia)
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

if (!EVOLUTION_API_URL || !EVOLUTION_API_KEY) {
  console.warn('⚠️ Atenção: EVOLUTION_API_URL ou EVOLUTION_API_KEY não foram definidos.');
}

// 3. Inicialização do Express
const app = express();
app.use(express.json({ limit: '10mb' }));

app.get('/', (req, res) => {
  res.json({ status: 'online', service: 'kad-bot-bridge', instance: EVOLUTION_INSTANCE });
});

// Helper: Extrai número de telefone limpo (55...) tratando @lid e @s.whatsapp.net
function extrairTelefone(key) {
  if (!key) return null;
  const remote = key.remoteJid || '';
  const alt = key.remoteJidAlt || '';

  // Ignora mensagens de grupos ou status do WhatsApp
  if (remote.endsWith('@g.us') || remote === 'status@broadcast') {
    return null;
  }

  let alvo = remote;
  if (remote.endsWith('@lid') && alt.endsWith('@s.whatsapp.net')) {
    alvo = alt;
  } else if (!remote.endsWith('@s.whatsapp.net') && alt) {
    alvo = alt;
  }

  const digitos = alvo.split('@')[0].replace(/\D/g, '');
  return digitos.length >= 10 ? digitos : null;
}

// Helper: Extrai o texto da mensagem a partir da estrutura da Evolution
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

// Helper: Identifica o tipo de mensagem
function extrairTipo(msg) {
  if (!msg) return 'texto';
  if (msg.imageMessage) return 'imagem';
  if (msg.audioMessage) return 'audio';
  if (msg.documentMessage) return 'documento';
  if (msg.videoMessage) return 'video';
  return 'texto';
}

// 4. Webhook recebido da Evolution API
app.post('/webhook', async (req, res) => {
  res.status(200).json({ received: true });

  try {
    const body = req.body;
    const event = body.event || body.type;

    // Processa apenas upsert de mensagens
    if (event !== 'messages.upsert' && event !== 'MESSAGES_UPSERT') {
      return;
    }

    const data = body.data || body;
    const key = data.key;
    if (!key) return;

    const telefone = extrairTelefone(key);
    if (!telefone) return;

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

      console.log(`📱 [Celular/Saída] Mensagem enviada para ${telefone}: "${texto || tipo}"`);

      // Grava na subcoleção de mensagens da conversa
      await db
        .collection('conversas')
        .doc(telefone)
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

      // Atualiza a conversa na listagem principal
      await db
        .collection('conversas')
        .doc(telefone)
        .set(
          {
            ultimaMensagem: texto || `[${tipo}]`,
            ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
            ultimaDirecao: 'saida'
          },
          { merge: true }
        );

      return; // Encerra aqui para o robô não responder à própria mensagem
    }

    // ========================================================
    // CASO B: Mensagem de entrada (enviada pelo paciente)
    // ========================================================
    console.log(`📩 [Entrada] Mensagem de ${telefone} (${pushName}): "${texto || tipo}"`);

    // 1. Grava no histórico da conversa
    await db
      .collection('conversas')
      .doc(telefone)
      .collection('mensagens')
      .doc(mensagemId)
      .set(
        {
          direcao: 'entrada',
          origem: 'paciente',
          tipo,
          texto: texto || `[${tipo}]`,
          enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
          status: 'entregue'
        },
        { merge: true }
      );

    // 2. Atualiza ou cria a conversa
    const conversaRef = db.collection('conversas').doc(telefone);
    const docConversa = await conversaRef.get();

    const dadosAtualizacao = {
      ultimaMensagem: texto || `[${tipo}]`,
      ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
      ultimaDirecao: 'entrada',
      naoLidas: admin.firestore.FieldValue.increment(1),
      atualizadoEm: admin.firestore.FieldValue.serverTimestamp()
    };

    if (pushName && (!docConversa.exists || !docConversa.data()?.nome)) {
      dadosAtualizacao.nome = pushName;
    }

    if (!docConversa.exists) {
      dadosAtualizacao.modo = 'robo';
      dadosAtualizacao.etapa = 'novo';
      dadosAtualizacao.etiquetas = [];
      dadosAtualizacao.criadoEm = admin.firestore.FieldValue.serverTimestamp();
      if (!dadosAtualizacao.nome) dadosAtualizacao.nome = telefone;
    }

    await conversaRef.set(dadosAtualizacao, { merge: true });

  } catch (err) {
    console.error('❌ Erro ao processar webhook:', err);
  }
});

// 5. Escuta da coleção `fila_envio` (disparos originados pelo CRM)
function iniciarFilaEnvio() {
  console.log('🔄 Iniciando escuta da coleção fila_envio...');

  db.collection('fila_envio')
    .where('status', '==', 'pendente')
    .onSnapshot((snapshot) => {
      snapshot.docChanges().forEach(async (change) => {
        if (change.type !== 'added' && change.type !== 'modified') return;

        const doc = change.doc;
        const dados = doc.data();
        const filaId = doc.id;

        const telefone = (dados.telefone || '').replace(/\D/g, '');
        const texto = (dados.texto || '').trim();

        if (!telefone || !texto) {
          await doc.ref.update({ status: 'erro', erro: 'Telefone ou texto inválido' });
          return;
        }

        try {
          console.log(`📤 Enviando da fila [${filaId}] para ${telefone}...`);

          const resp = await fetch(`${EVOLUTION_API_URL}/message/sendText/${encodeURIComponent(EVOLUTION_INSTANCE)}`, {
            method: 'POST',
            headers: {
              apikey: EVOLUTION_API_KEY,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              number: telefone,
              text: texto
            })
          });

          if (!resp.ok) {
            const erroJson = await resp.text();
            throw new Error(`Evolution status ${resp.status}: ${erroJson}`);
          }

          const retorno = await resp.json();
          const wppId = retorno?.key?.id || filaId;

          // Marca como enviada na fila
          await doc.ref.update({
            status: 'enviada',
            enviadaEm: admin.firestore.FieldValue.serverTimestamp(),
            mensagemId: wppId
          });

          // Grava a mensagem na subcoleção do paciente
          await db
            .collection('conversas')
            .doc(telefone)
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

          // Atualiza a conversa
          await db
            .collection('conversas')
            .doc(telefone)
            .set(
              {
                ultimaMensagem: texto,
                ultimaMensagemEm: admin.firestore.FieldValue.serverTimestamp(),
                ultimaDirecao: 'saida'
              },
              { merge: true }
            );

          console.log(`✅ Fila [${filaId}] enviada com sucesso para ${telefone}.`);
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
      console.error('❌ Erro no listener da fila_envio:', err.message);
      // Tenta reconectar após 5 segundos em caso de queda de rede
      setTimeout(iniciarFilaEnvio, 5000);
    });
}

iniciarFilaEnvio();

// 6. Subida do servidor
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`🚀 kad-bot-bridge rodando na porta ${PORT}`);
});
