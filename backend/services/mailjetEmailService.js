
const https = require("https");

function sendEmail({ to, subject, text, html }) {
    return new Promise((resolve, reject) => {
        const apiKey = process.env.MAILJET_API_KEY;
        const secretKey = process.env.MAILJET_SECRET_KEY;
        const senderEmail = process.env.MAILJET_SENDER_EMAIL;

        if (!apiKey || !secretKey || !senderEmail) {
            return reject(new Error("MAILJET_CONFIGURATION_MISSING"));
        }

        if (!to || !subject || (!text && !html)) {
            return reject(new Error("INVALID_EMAIL_DETAILS"));
        }

        const payload = JSON.stringify({
            Messages: [{
                From: {
                    Email: senderEmail,
                    Name: "SecureVault"
                },
                To: [{ Email: to }],
                Subject: subject,
                ...(text ? { TextPart: text } : {}),
                ...(html ? { HTMLPart: html } : {})
            }]
        });

        const auth = Buffer.from(
            `${apiKey}:${secretKey}`
        ).toString("base64");

        const request = https.request({
            hostname: "api.mailjet.com",
            path: "/v3.1/send",
            method: "POST",
            headers: {
                Authorization: `Basic ${auth}`,
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload)
            },
            timeout: 15000
        }, (response) => {
            let body = "";

            response.on("data", chunk => body += chunk);

            response.on("end", () => {
                let result;

                try {
                    result = JSON.parse(body);
                } catch {
                    return reject(new Error("MAILJET_INVALID_RESPONSE"));
                }

                if (
                    response.statusCode >= 200 &&
                    response.statusCode < 300 &&
                    result.Messages?.[0]?.Status === "success"
                ) {
                    return resolve(result.Messages[0]);
                }

                const error = new Error(
                    `MAILJET_EMAIL_FAILED: ${JSON.stringify(result)}`
                );
                error.code = response.statusCode;
                reject(error);
            });
        });

        request.on("timeout", () => {
            request.destroy(new Error("MAILJET_REQUEST_TIMEOUT"));
        });

        request.on("error", reject);
        request.write(payload);
        request.end();
    });
}

module.exports = { sendEmail };
