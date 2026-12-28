// Same Mongo Atlas connection pattern used by Node-Fighters-Edge and
// MicroServices/delete-unused-player-service — same cluster, same
// `Fighters-Edge` database, so this service reads/writes into the app's
// live collections rather than a separate database.
const mongoose = require('mongoose');

mongoose.set('autoCreate', false); // don't create missing collections on connect

let connected = false;

function connect() {
  if (connected) return Promise.resolve(mongoose.connection);

  const dbUsername = process.env.DB_USERNAME;
  const dbPassword = process.env.DB_PASSWORD;

  if (!dbUsername || !dbPassword) {
    return Promise.reject(new Error('DB_USERNAME and DB_PASSWORD environment variables are required'));
  }

  const connectionString = `mongodb+srv://${encodeURIComponent(dbUsername)}:${encodeURIComponent(dbPassword)}@cluster0.vdh52.mongodb.net/Fighters-Edge?retryWrites=true&w=majority`;

  return mongoose.connect(connectionString, {
    serverSelectionTimeoutMS: 10000,
  }).then((conn) => {
    connected = true;
    console.log('MongoDB connection succeeded');
    return conn.connection;
  });
}

function disconnect() {
  if (!connected) return Promise.resolve();
  connected = false;
  return mongoose.disconnect();
}

module.exports = { connect, disconnect, mongoose };
