# Mailer - Node.js SMTP Server

A lightweight SMTP server that captures incoming emails and stores them directly in a MySQL database for the Mailer email testing platform.

## 🚀 Features

- **SMTP Server** running on port 2525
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
- `emails` - Email metadata and content
- `attachments` - Attachment metadata
- `headers` - Email headers
- `inboxes` - Email inboxes (at least one inbox must exist)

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

## 🧪 Testing

Configure any application to send emails via SMTP:

```env
MAIL_MAILER=smtp
MAIL_HOST=127.0.0.1
MAIL_PORT=2525
MAIL_USERNAME=null
MAIL_PASSWORD=null
MAIL_ENCRYPTION=null
```

Send a test email and it will be captured and stored in the database.

## 📁 Project Structure

```
src/
├── config/
│   └── database.ts       # Knex database configuration
├── services/
│   ├── emailParser.ts    # Email parsing logic
│   └── emailStorage.ts   # Database storage operations
├── types/
│   └── email.ts          # TypeScript interfaces
├── utils/
│   └── logger.ts         # Logging utility
└── server.ts             # Main SMTP server
```

## 🔧 How It Works

1. **SMTP Server** listens on port 2525
2. **Email Received** - incoming email stream is captured
3. **Parsing** - `emailParser` extracts all email components
4. **Storage** - `emailStorage` saves to database in a transaction:
   - Email record → `emails` table
   - Headers → `headers` table
   - Attachments → saved to disk + metadata in `attachments` table
5. **Confirmation** - SMTP acknowledgment sent to sender

## 🛡️ Error Handling

- Database transaction rollback on errors
- Proper error logging
- SMTP error responses
- Graceful shutdown on SIGTERM/SIGINT

## 📊 Logging

Logs include:
- SMTP connections/disconnections
- Email received events
- Parsing progress
- Database operations
- Errors and warnings

Log levels: `debug`, `info`, `warn`, `error`

## 🔗 Integration with Laravel

This Node server **writes** to the database, while Laravel **reads** from it to display emails in the dashboard. No API calls between services - they share the same MySQL database.

## 📝 License

ISC