const express = require("express");
const admin = require("firebase-admin");

// 1. Inicializa o Firebase com a chave passada via variável de ambiente
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();
const app = express();
app.use(express.json());

const EVOLUTION_URL = process.env.EVOLUTION_API_URL;
const EVOLUTION_KEY = process.env.EVOLUTION_API_KEY;
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || "AtendKAD";

// Rota de teste
app.get("/", (req, res) => {
  res.send("Ponte WhatsApp KAD está online!");
});

// ==========================================
// 2. RECEBE MENSAGENS DO WHATSAPP (ENTRADA)
// ==========================================
app.post("/webhook", async (req, res) => {
  res.sendStatus(200); // Responde 200 rápido para a Evolution

  try {
    const data = req.body?.data;
    if (!data) return;

    const key = data.key || {};
    // Ignora mensagens enviadas pelo próprio número (a menos que queira espelhar)
    if (key.fromMe) return;

    const remoteJid = key.remoteJid || "";
    // Ignora grupos e status do WhatsApp
    if (!remoteJid.endsWith("@s.whatsapp.net")) return;

    const telefone = remoteJid.replace("@s.whatsapp.net", "").replace(/\D/g, "");
    if (!telefone) return;

    // Extrai o texto da mensagem
    const msg = data.message || {};
    const texto =
      msg.conversation ||
      msg.extendedTextMessage?.text ||
      msg.imageMessage?.caption ||
      msg.videoMessage?.caption ||
      "(Mídia/Áudio recebido)";

    const nome = data.pushName || "Paciente";
    const msgId = key.id || String(Date.now());

    const conversaRef = db.collection("conversas").doc(telefone);
    const conversaSnap = await conversaRef.get();

    const agora = admin.firestore.FieldValue.serverTimestamp();

    if (!conversaSnap.exists) {
      // Primeira conversa do paciente
      await conversaRef.set({
        nome: nome,
        pacienteId: null,
        fotoUrl: null,
        ultimaMensagem: texto,
        ultimaMensagemEm: agora,
        ultimaDirecao: "entrada",
        naoLidas: 1,
        modo: "humano", // Futuramente você pode mudar para 'robo'
        etapa: "novo",
        etiquetas: [],
        criadoEm: agora,
        atualizadoEm: agora
      });
    } else {
      // Atualiza conversa existente
      await conversaRef.update({
        ultimaMensagem: texto,
        ultimaMensagemEm: agora,
        ultimaDirecao: "entrada",
        naoLidas: admin.firestore.FieldValue.increment(1),
        atualizadoEm: agora
      });
    }

    // Grava a mensagem na subcoleção de mensagens
    await conversaRef.collection("mensagens").doc(msgId).set({
      direcao: "entrada",
      origem: "paciente",
      tipo: "texto",
      texto: texto,
      midiaUrl: null,
      enviadaEm: agora,
      status: "entregue",
      autorNome: nome
    });

    console.log(`[ENTRADA] Mensagem recebida de ${telefone}: ${texto}`);
  } catch (err) {
    console.error("Erro no webhook:", err);
  }
});

// ==========================================
// 3. ENVIA RESPOSTAS DO ATENDKAD (SAÍDA)
// ==========================================
console.log("Iniciando escuta da fila_envio...");
db.collection("fila_envio")
  .where("status", "==", "pendente")
  .onSnapshot((snapshot) => {
    snapshot.docChanges().forEach(async (change) => {
      if (change.type === "added") {
        const item = change.doc.data();
        const docId = change.doc.id;
        const { telefone, texto, atendenteNome } = item;

        try {
          console.log(`[SAÍDA] Enviando para ${telefone}: ${texto}`);

          // Dispara para a Evolution API
          const response = await fetch(
            `${EVOLUTION_URL}/message/sendText/${EVOLUTION_INSTANCE}`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                apikey: EVOLUTION_KEY
              },
              body: JSON.stringify({
                number: telefone,
                text: texto
              })
            }
          );

          if (!response.ok) {
            const errData = await response.text();
            throw new Error(`Falha Evolution (${response.status}): ${errData}`);
          }

          const resJson = await response.json();
          const zapId = resJson?.key?.id || String(Date.now());
          const agora = admin.firestore.FieldValue.serverTimestamp();

          // 1. Marca como enviada na fila
          await db.collection("fila_envio").doc(docId).update({
            status: "enviada",
            enviadaEm: agora
          });

          // 2. Grava a mensagem na conversa do paciente para aparecer na tela
          const conversaRef = db.collection("conversas").doc(telefone);
          await conversaRef.collection("mensagens").doc(zapId).set({
            direcao: "saida",
            origem: "recepcao",
            tipo: "texto",
            texto: texto,
            enviadaEm: agora,
            status: "enviada",
            autorNome: atendenteNome || "Recepção"
          });

          // 3. Atualiza o resumo da conversa
          await conversaRef.update({
            ultimaMensagem: texto,
            ultimaMensagemEm: agora,
            ultimaDirecao: "saida",
            naoLidas: 0,
            atualizadoEm: agora
          });

          console.log(`[SAÍDA] Sucesso no envio para ${telefone}`);
        } catch (err) {
          console.error(`Erro ao processar envio ${docId}:`, err);
          await db.collection("fila_envio").doc(docId).update({
            status: "erro",
            erro: err.message
          });
        }
      }
    });
  });

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Ponte rodando na porta ${PORT}`);
});
