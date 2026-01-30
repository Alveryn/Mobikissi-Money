const functions = require("firebase-functions");
const admin = require("firebase-admin");
const cors = require("cors")({ origin: true });
const PDFDocument = require("pdfkit");
const { Storage } = require("@google-cloud/storage");
const nodemailer = require("nodemailer");

admin.initializeApp();

const db = admin.firestore();
const storage = new Storage();
const bucket = storage.bucket("mobikissi-money-entreprise.appspot.com");

// ===============================
// 🔐 CONFIG EMAIL
// ===============================
const emailUser = functions.config().email.user;
const emailPass = functions.config().email.pass;

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: { user: emailUser, pass: emailPass },
});

// =========================================================
// 🔐 LOGIN MOBIKISSI (AUTH CLIENT)
// =========================================================
exports.loginMobikissiAchatVente = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    try {
      if (req.method !== "POST")
        return res.status(405).json({ success: false, error: "Méthode non autorisée" });

      const { userId, pin } = req.body;
      if (!userId || !pin)
        return res.status(400).json({ success: false, error: "userId et pin requis" });

      const snap = await db.collection("mobikissiAchatVente").where("userId", "==", userId).limit(1).get();
      if (snap.empty)
        return res.status(404).json({ success: false, error: "Compte introuvable" });

      const doc = snap.docs[0];
      const data = doc.data();

      if (data.pin !== pin)
        return res.status(401).json({ success: false, error: "PIN incorrect" });

      return res.status(200).json({ success: true, userId: data.userId, amount: data.amount, docId: doc.id });
    } catch (err) {
      console.error("Erreur login :", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });
});

// =========================================================
// 💸 PAIEMENT + REÇU + PDF + EMAIL AUTOMATIQUE (VERSION STABLE)
// =========================================================
exports.payWithMobikissi = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    try {
      if (req.method !== "POST") {
        return res.status(405).json({ success: false, error: "Méthode non autorisée" });
      }

      const { docId, userId, amountToPay, productRef, emailTo } = req.body;

      if (!docId || !userId || !amountToPay || !emailTo) {
        return res.status(400).json({
          success: false,
          error: "docId, userId, amountToPay et emailTo sont requis",
        });
      }

      const userRef = db.collection("mobikissiAchatVente").doc(docId);
      let newAmount = 0;

      // ===============================
      // 🔐 TRANSACTION SOLDE
      // ===============================
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(userRef);
        if (!snap.exists) throw new Error("Compte introuvable");

        const data = snap.data();
        if (data.userId !== userId) throw new Error("Utilisateur non autorisé");
        if (data.amount < amountToPay) throw new Error("Solde insuffisant");

        newAmount = data.amount - amountToPay;
        tx.update(userRef, {
          amount: newAmount,
          lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
        });
      });

      // ===============================
      // 🧾 CRÉATION DU REÇU
      // ===============================
      const receiptRef = db.collection("mobikissiRecus").doc();
      const receiptId = receiptRef.id;

      await receiptRef.set({
        receiptId,
        userId,
        amount: amountToPay,
        description: `Paiement MOBIKISSI ${productRef || ""}`,
        plateformeTransaction: "MOBIKISSI",
        status: "success",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        referencePdfUrl: "",
      });

      // ===============================
      // 📄 GÉNÉRATION PDF (PROMISE / AWAIT)
      // ===============================
      const pdfBuffer = await new Promise((resolve, reject) => {
        const doc = new PDFDocument();
        const buffers = [];

        doc.on("data", (data) => buffers.push(data));
        doc.on("end", () => resolve(Buffer.concat(buffers)));
        doc.on("error", reject);

        doc.fontSize(18).text("MOBIKISSI MONEY", { align: "center" });
        doc.moveDown();
        doc.fontSize(14).text("REÇU DE PAIEMENT", { align: "center" });
        doc.moveDown();
        doc.fontSize(12).text(`Référence : MK-${receiptId}`);
        doc.text(`Utilisateur : ${userId}`);
        doc.text(`Montant : ${amountToPay} XAF`);
        doc.text(`Description : ${productRef || "N/A"}`);
        doc.text(`Plateforme : MOBIKISSI`);
        doc.text(`Date : ${new Date().toLocaleString("fr-FR")}`);
        doc.moveDown();
        doc.text("Merci pour votre confiance.");
        doc.text("Mobikissi Money");

        doc.end();
      });

      // ===============================
      // ☁️ UPLOAD PDF + URL SIGNÉE
      // ===============================
      const fileName = `receipts-${receiptId}.pdf`;
      const file = bucket.file(fileName);

      await file.save(pdfBuffer, {
        contentType: "application/pdf",
        resumable: false,
      });

      const [pdfUrl] = await file.getSignedUrl({
        version: "v4",
        action: "read",
        expires: Date.now() + 60 * 60 * 1000, // 1 heure
      });

      await receiptRef.update({ referencePdfUrl: pdfUrl });

      // ===============================
      // 📧 ENVOI EMAIL AU CLIENT
      // ===============================
      await transporter.sendMail({
        from: `"Mobikissi Money" <${emailUser}>`,
        to: emailTo,
        subject: `Votre reçu Mobikissi – Réf ${receiptId}`,
        text: `Bonjour,

Vous avez effectué un paiement de ${amountToPay} XAF.

Télécharger votre reçu :
${pdfUrl}

Merci pour votre confiance.
Mobikissi Money`,
      });

      // ===============================
      // ✅ RÉPONSE FINALE
      // ===============================
      return res.status(200).json({
        success: true,
        newAmount,
        receiptId,
        pdfUrl,
        emailSent: true,
      });

    } catch (err) {
      console.error("ERREUR payWithMobikissi :", err);

      let status = 500;
      if (err.message.includes("Compte introuvable")) status = 404;
      if (err.message.includes("Utilisateur non autorisé")) status = 403;
      if (err.message.includes("Solde insuffisant")) status = 400;

      return res.status(status).json({
        success: false,
        error: err.message,
      });
    }
  });
});
