
const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";

async function sendEmail({ to, subject, text, html }) {
    const apiKey = process.env.BREVO_API_KEY;
    const senderEmail = process.env.BREVO_SENDER_EMAIL;
    const senderName = process.env.BREVO_SENDER_NAME || "SecureVault";

    if (!apiKey || !senderEmail) {
        throw new Error("BREVO_EMAIL_CONFIGURATION_MISSING");
    }

    if (!to || !subject || (!text && !html)) {
        throw new Error("INVALID_EMAIL_DETAILS");
    }

    const response = await fetch(BREVO_API_URL, {
        method: "POST",
        headers: {
            "accept": "application/json",
            "api-key": apiKey,
            "content-type": "application/json"
        },
        body: JSON.stringify({
            sender: {
                name: senderName,
                email: senderEmail
            },
            to: [{ email: to }],
            subject,
            textContent: text,
            htmlContent: html
        }),
        signal: AbortSignal.timeout(15000)
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
        const error = new Error(
            `BREVO_EMAIL_FAILED: ${response.status} ${result.message || "Email delivery request failed"}`
        );

        error.statusCode = response.status;
        throw error;
    }

    return result;
}

module.exports = { sendEmail };
