// ===============================
// IMPORTS & INITIALISATION
// ===============================
const functions = require("firebase-functions");
const admin = require("firebase-admin");
const cors = require("cors")({ origin: true });
const PDFDocument = require("pdfkit");
const { Storage } = require("@google-cloud/storage");
const nodemailer = require("nodemailer");
const fetch = require("node-fetch");

admin.initializeApp();
const db = admin.firestore();
const storage = new Storage();
const bucket = storage.bucket("mobikissi-money-entreprise.appspot.com");

// ===============================
// CONFIG EMAIL
// ===============================
const emailConfig = functions.config().email || {};
const emailUser = emailConfig.user || "test@example.com";
const emailPass = emailConfig.pass || "123456";

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: { user: emailUser, pass: emailPass },
});

// ===============================
// CONFIG PAYPAL
// ===============================
const paypalConfig = functions.config().paypal || {};
const paypalClientId = paypalConfig.client_id || "sandbox-client-id"; 
const paypalSecret   = paypalConfig.secret || "sandbox-secret";

// ===============================
// LOGIN MOBIKISSI
// ===============================
exports.loginMobikissiAchatVente = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    try {
      if (req.method !== "POST")
        return res.status(405).json({ success: false, error: "Méthode non autorisée" });

      const { userId, pin } = req.body;
      if (!userId || !pin)
        return res.status(400).json({ success: false, error: "userId et pin requis" });

      const snap = await db.collection("mobikissiAchatVente")
                           .where("userId", "==", userId)
                           .limit(1)
                           .get();

      if (snap.empty)
        return res.status(404).json({ success: false, error: "Compte introuvable" });

      const doc = snap.docs[0];
      const data = doc.data();

      if (data.pin !== pin)
        return res.status(401).json({ success: false, error: "PIN incorrect" });

      return res.status(200).json({ 
        success: true, 
        userId: data.userId, 
        amount: data.amount, 
        docId: doc.id 
      });
    } catch (err) {
      console.error("Erreur login :", err);
      return res.status(500).json({ success: false, error: err.message });
    }
  });
});

// ===============================
// PAIEMENT MOBIKISSI + PDF + EMAIL
// ===============================
exports.payWithMobikissi = functions.https.onRequest((req, res) => {
  cors(req, res, async () => {
    try {
      const { docId, userId, amountToPay, currency, productRef, emailTo } = req.body;

      if (!docId || !userId || !amountToPay || !currency || !emailTo) {
        return res.status(400).send({ error: "docId, userId, amountToPay, currency et emailTo requis" });
      }

      const userRef = db.collection("mobikissiAchatVente").doc(docId);
      let newAmount = 0;

      // 🔐 Transaction solde
      await db.runTransaction(async (tx) => {
        const snap = await tx.get(userRef);
        if (!snap.exists) throw new Error("Compte introuvable");

        const data = snap.data();
        if (data.userId !== userId) throw new Error("Utilisateur non autorisé");
        if (data.amount < amountToPay) throw new Error("Solde insuffisant");

        newAmount = data.amount - amountToPay;
        tx.update(userRef, { amount: newAmount, lastUpdated: admin.firestore.FieldValue.serverTimestamp() });
      });

      // 🧾 Création du reçu
      const receiptRef = db.collection("mobikissiRecus").doc();
      const receiptId = receiptRef.id;

      await receiptRef.set({
        receiptId,
        userId,
        amount: amountToPay,
        currency,
        description: `Paiement MOBIKISSI ${productRef || ""}`,
        plateformeTransaction: "MOBIKISSI",
        status: "success",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        referencePdfUrl: "",
      });

      // 📄 Génération PDF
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
        doc.text(`Montant : ${amountToPay} ${currency}`);
        doc.text(`Description : ${productRef || "N/A"}`);
        doc.text(`Plateforme : MOBIKISSI`);
        doc.text(`Date : ${new Date().toLocaleString("fr-FR")}`);
        doc.moveDown();
        doc.text("Merci pour votre confiance.");
        doc.text("Mobikissi Money");

        doc.end();
      });

      // ☁️ Upload PDF + URL signée
      const fileName = `receipts-${receiptId}.pdf`;
      const file = bucket.file(fileName);

      await file.save(pdfBuffer, { contentType: "application/pdf", resumable: false });

      const [pdfUrl] = await file.getSignedUrl({
        version: "v4",
        action: "read",
        expires: Date.now() + 60 * 60 * 1000,
      });

      await receiptRef.update({ referencePdfUrl: pdfUrl });

      // 📧 Envoi email
      await transporter.sendMail({
        from: `"Mobikissi Money" <${emailUser}>`,
        to: emailTo,
        subject: `Votre reçu Mobikissi – Réf ${receiptId}`,
        text: `Bonjour,\n\nVous avez effectué un paiement de ${amountToPay} ${currency}.\n\nTélécharger votre reçu :\n${pdfUrl}\n\nMerci pour votre confiance.\nMobikissi Money`,
      });

      // ✅ Réponse finale
      res.send({ success: true, newAmount, receiptId, pdfUrl, emailSent: true });

    } catch (err) {
      console.error("ERREUR payWithMobikissi :", err);
      let status = 500;
      if (err.message.includes("Compte introuvable")) status = 404;
      if (err.message.includes("Utilisateur non autorisé")) status = 403;
      if (err.message.includes("Solde insuffisant")) status = 400;
      res.status(status).send({ success: false, error: err.message });
    }
  });
});

// ===============================
// PAYPAL FLOW + CAPTURE
// ===============================
exports.payWithPaypalFlow = functions.https.onRequest(async (req, res) => {
  cors(req, res, async () => {
    try {
      const { docId, userId, amount, currency } = req.body;
      if (!docId || !userId || amount === undefined || !currency)
        return res.status(400).json({ success: false, error: "docId, userId, amount et currency requis" });

      const numericAmount = Math.floor(Number(amount));
      if (!numericAmount || numericAmount <= 0)
        return res.status(400).json({ success: false, error: "Montant invalide" });

      const SUPPORTED_CURRENCIES = ["USD","EUR","GBP","AUD","CAD","CHF","JPY","XAF","KRW"];
      if (!SUPPORTED_CURRENCIES.includes(currency))
        return res.status(400).json({ success: false, error: `Devise ${currency} non supportée par PayPal` });

      const NO_DECIMALS = ["XAF","JPY","KRW"];
      const valueToSend = NO_DECIMALS.includes(currency) ? numericAmount.toString() : numericAmount.toFixed(2);

      const auth = Buffer.from(`${paypalClientId}:${paypalSecret}`).toString("base64");

      const tokenRes = await fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
      });

      const tokenData = await tokenRes.json();
      if (!tokenData.access_token)
        return res.status(500).json({ success: false, error: "Impossible d'obtenir le token PayPal" });

      const orderRes = await fetch("https://api-m.sandbox.paypal.com/v2/checkout/orders", {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenData.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          intent: "CAPTURE",
          purchase_units: [{ amount: { currency_code: currency, value: valueToSend }, description: "Recharge Mobikissi-PAY" }],
          application_context: {
            return_url: "https://mobikissi-pay.web.app/paypal-success",
            cancel_url: "https://mobikissi-pay.web.app/paypal-cancel",
          },
        }),
      });

      const orderData = await orderRes.json();
      if (!orderData.links || !Array.isArray(orderData.links))
        return res.status(500).json({ success: false, error: "Order PayPal invalide" });

      const approvalLink = orderData.links.find((l) => l.rel === "approve");
      if (!approvalLink)
        return res.status(500).json({ success: false, error: "Lien d'approbation PayPal introuvable" });

      return res.json({ success: true, orderId: orderData.id, approvalUrl: approvalLink.href });

    } catch (error) {
      console.error("payWithPaypalFlow ERREUR:", error);
      return res.status(500).json({ success: false, error: error.message });
    }
  });
});

exports.capturePaypalOrder = functions.https.onRequest(async (req, res) => {
  cors(req, res, async () => {
    try {
      const { docId, userId, orderId, currency } = req.body;
      if (!docId || !userId || !orderId || !currency)
        return res.status(400).json({ success: false, error: "docId, userId, orderId et currency requis" });

      const auth = Buffer.from(`${paypalClientId}:${paypalSecret}`).toString("base64");

      const tokenRes = await fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
        method: "POST",
        headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=client_credentials",
      });

      const tokenData = await tokenRes.json();
      if (!tokenData.access_token)
        return res.status(500).json({ success: false, error: "Impossible d'obtenir le token PayPal" });

      const captureRes = await fetch(`https://api-m.sandbox.paypal.com/v2/checkout/orders/${orderId}/capture`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenData.access_token}`, "Content-Type": "application/json" },
      });

      const captureData = await captureRes.json();
      if (captureData.status !== "COMPLETED")
        return res.status(500).json({ success: false, error: "Paiement non complété" });

      const amountCaptured = parseFloat(captureData.purchase_units[0].payments.captures[0].amount.value);

      const userRef = db.collection("MOBIKISSI-PAY").doc(docId);
      const snap = await userRef.get();
      if (!snap.exists || snap.data().userId !== userId)
        return res.status(404).json({ success: false, error: "Compte introuvable ou non autorisé" });

      const newAmount = (snap.data().amount || 0) + amountCaptured;
      await userRef.update({ amount: newAmount, lastUpdated: admin.firestore.FieldValue.serverTimestamp() });

      await db.collection("mobikissiTransactions").add({
        userId,
        amount: amountCaptured,
        currency,
        source: "PAYPAL",
        status: "success",
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      return res.json({ success: true, newAmount, currency, message: "Paiement PayPal capturé avec succès" });

    } catch (error) {
      console.error("capturePaypalOrder ERREUR:", error);
      return res.status(500).json({ success: false, error: error.message });
    }
  });
});
