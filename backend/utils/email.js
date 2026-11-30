// Shared Brevo email sender (OTP mail + chat alerts). Used to live inline
// in authController.js; extracted so message alerts reuse the exact same
// sender, env vars and fail behaviour instead of a second copy.
//
// Email is sent via the Brevo HTTP API (not SMTP) because Render's
// outbound SMTP connections to Gmail time out on every port. Brevo works
// over HTTPS, which Render can reach. Free plan: 300 emails/day to any
// recipient — but the sender address must be verified in Brevo first
// (Settings -> Senders, Domains & Dedicated IPs -> Senders). Resend was
// dropped 2026-11-09: its testing-mode account could only send to the
// account owner's own address (403 validation_error for every other
// recipient), so no other user could ever receive an OTP.
const getEmailConfigurationError = () => {
  const requiredSettings = ['BREVO_API_KEY', 'BREVO_FROM', 'JWT_SECRET'];
  const missingSettings = requiredSettings.filter((setting) => !process.env[setting]);
  if (missingSettings.length > 0) {
    return `Email verification is not configured. Add these settings to backend/.env: ${missingSettings.join(', ')}.`;
  }
  return null;
};

const sendEmailViaBrevo = async ({ to, subject, text }) => {
  const configurationError = getEmailConfigurationError();
  if (configurationError) throw new Error(configurationError);

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'LocalKart', email: process.env.BREVO_FROM },
      to: [{ email: to }],
      subject,
      textContent: text,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Email sending failed (${response.status}): ${detail}`);
  }
};

module.exports = { getEmailConfigurationError, sendEmailViaBrevo };
