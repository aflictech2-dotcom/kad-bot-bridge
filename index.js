const express = require("express");
const admin = require("firebase-admin");

// 1. Parser seguro que extrai o JSON mesmo se houver aspas ou espaços extras
function carregarCredenciais() {
  let raw = (process.env.FIREBASE_SERVICE_ACCOUNT || "").trim();
  const inicio = raw.indexOf("{");
  const fim = raw.lastIndexOf("}");
  if (inicio === -1 || fim === -1 || fim <= inicio) {
    throw new Error("Credencial do Firebase inválida ou vazia na variável FIREBASE_SERVICE_ACCOUNT");
  }
  return JSON.parse(raw.substring(inicio, fim + 1));
}

const serviceAccount = carregarCredenciais();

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
  res.sendStatus(200);

  try {
    const data = req.body?.data;
    if (!data) return;

    const key = data.key || {};
    if (key.fromMe) return;

    const remoteJid = key.remoteJid || "";
    if (!remoteJid.endsWith("@s.whatsapp.net")) return;

    const telefone = remoteJid.replace("@s.whatsapp.net", "").replace(/\D/g, "");
    if (!telefone) return;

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
      await conversaRef.set({
        nome: nome,
        pacienteId: null,
        fotoUrl: null,
        ultimaMensagem: texto,
        ultimaMensagemEm: agora,
        ultimaDirecao: "entrada",
        naoLidas: 1,
        modo: "humano",
        etapa: "novo",
        etiquetas: [],
        criadoEm: agora,
        atualizadoEm: agora
      });
    } else {
      await conversaRef.update({
        ultimaMensagem: texto,
        ultimaMensagemEm: agora,
        ultimaDirecao: "entrada",
        naoLidas: admin.firestore.FieldValue.increment(1),
        atualizadoEm: agora
      });
    }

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

          await db.collection("fila_envio").doc(docId).update({
            status: "enviada",
            enviadaEm: agora
          });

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
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Ponte rodando na porta ${PORT} em 0.0.0.0`);
});
