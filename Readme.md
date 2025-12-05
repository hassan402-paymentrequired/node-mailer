# Mailer - Node.js SMTP Server

A lightweight SMTP server that captures incoming emails and stores them directly in a MySQL database for the Mailer email testing platform.

## 🚀 Features

- **SMTP Server** running on port 2525
- **SMTP Authentication** - routes emails to correct inbox based on credentials
- **Direct Database Writes** - no API calls needed
- **Email Parsing** - extracts all email components (headers, body, attachments)
- **Attachment Storage** - saves attachments to disk
- **Transaction Support** - ensures data consistency
- **Graceful Shutdown** - proper cleanup on exit
- **Comprehensive Logging** - track all SMTP events

## 📦 Installation

```bash
npm install
```

## ⚙️ Configuration

Copy `.env.example` to `.env` and configure:

```env
# Database Configuration
DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=your_password
DB_NAME=mailer

# SMTP Server Configuration
SMTP_PORT=2525

# Storage
ATTACHMENTS_PATH=./storage/attachments

# Logging
LOG_LEVEL=info
```

## 🗄️ Database Setup

The database schema is managed by Laravel. Make sure Laravel migrations have been run before starting the Node server.

Required tables:
- `projects` - User projects
- `inboxes` - Email inboxes with SMTP credentials
- `emails` - Email metadata and content
- `attachments` - Attachment metadata
- `headers` - Email headers

## 🏃 Running the Server

### Development Mode (with auto-reload)
```bash
npm run dev
```

### Production Mode
```bash
npm run build
npm start
```

## 🔐 How Email Routing Works

**Each inbox has unique SMTP credentials** that determine where emails are stored:

1. **Create an Inbox** in the Laravel dashboard
   - System generates unique `username` and `password`
   - Example: `inbox_abc123` / `random_secure_password`

2. **Configure Your Application** to use these credentials:
   ```env
   MAIL_MAILER=smtp
   MAIL_HOST=127.0.0.1
   MAIL_PORT=2525
   MAIL_USERNAME=inbox_abc123
   MAIL_PASSWORD=random_secure_password
   MAIL_ENCRYPTION=null
   ```

3. **Send Emails** - they are automatically routed to the correct inbox
   - SMTP server authenticates using username/password
   - Email is stored in the corresponding inbox
   - View emails in the Laravel dashboard

### Example: Multiple Applications

```bash
# Application 1 (Development)
MAIL_USERNAME=inbox_dev_xyz
MAIL_PASSWORD=dev_password_123

# Application 2 (Staging)
MAIL_USERNAME=inbox_staging_abc
MAIL_PASSWORD=staging_password_456

# Application 3 (Testing)
MAIL_USERNAME=inbox_test_def
MAIL_PASSWORD=test_password_789
```

Each application's emails will be stored in its own inbox, keeping them organized and separated.

## 🧪 Testing

### Quick Test with curl
```bash
# This will fail without valid credentials
curl --url 'smtp://127.0.0.1:2525' \
  --mail-from 'sender@example.com' \
  --mail-rcpt 'recipient@example.com' \
  --upload-file email.txt \
  --user 'inbox_username:inbox_password'
```

### Test with Node.js
```javascript
const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  host: '127.0.0.1',
  port: 2525,
  auth: {
    user: 'inbox_abc123',
    pass: 'your_inbox_password'
  }
});

transporter.sendMail({
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Test Email',
  text: 'This is a test email'
});
```

## 📁 Project Structure

```
src/
├── config/
│   └── database.ts       # Knex database configuration
├── services/
│   ├── emailParser.ts    # Email parsing logic
│   └── emailStorage.ts   # Database storage & authentication
├── types/
│   └── email.ts          # TypeScript interfaces
├── utils/
│   └── logger.ts         # Logging utility
└── server.ts             # Main SMTP server with auth
```

## 🔧 How It Works

1. **SMTP Connection** - Client connects to port 2525
2. **Authentication** - Server verifies inbox credentials
   - Looks up inbox by username/password in database
   - Stores inbox ID in session
3. **Email Received** - Incoming email stream is captured
4. **Parsing** - `emailParser` extracts all email components
5. **Storage** - `emailStorage` saves to database in a transaction:
   - Email record → `emails` table (linked to authenticated inbox)
   - Headers → `headers` table
   - Attachments → saved to disk + metadata in `attachments` table
6. **Confirmation** - SMTP acknowledgment sent to sender

## 🛡️ Error Handling

- Invalid credentials → SMTP authentication error
- Database transaction rollback on errors
- Proper error logging
- SMTP error responses
- Graceful shutdown on SIGTERM/SIGINT

## 📊 Logging

Logs include:
- SMTP connections/disconnections
- Authentication attempts (success/failure)
- Email received events with inbox ID
- Parsing progress
- Database operations
- Errors and warnings

Log levels: `debug`, `info`, `warn`, `error`

## 🔗 Integration with Laravel

This Node server **writes** to the database, while Laravel **reads** from it to display emails in the dashboard. No API calls between services - they share the same MySQL database.

### Data Flow
```
Application → SMTP Server (Node.js) → MySQL Database ← Laravel Dashboard
                    ↓
            Authenticates inbox
                    ↓
            Routes to correct inbox
```

## 🔒 Security Notes

- SMTP credentials are stored in plain text in the database (for testing purposes)
- In production, consider:
  - Hashing passwords
  - Using TLS/SSL for SMTP connections
  - Rate limiting
  - IP whitelisting

## 📝 License

ISC