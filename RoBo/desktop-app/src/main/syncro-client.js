const WebSocket = require('ws');
const log = require('./logger');

class SyncRoClient {
  constructor(port) {
    this.port = port;
    this.ws = null;
    this.connected = false;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 10;
    this.reconnectDelay = 1000;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const url = `ws://127.0.0.1:${this.port}`;
      log.info('SYNCRO_CLIENT', `Connecting to SyncRo at ${url}`);
      let settled = false;
      // A hung server opens no socket and emits no error — without this the
      // promise (and with it project:ready) never settles. Same if close
      // arrives before open.
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { this.ws && this.ws.terminate(); } catch {}
        reject(new Error(`SyncRo connect timed out (15s): ${url}`));
      }, 15000);
      const settleResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        resolve();
      };
      const settleReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        reject(err);
      };

      this.ws = new WebSocket(url);

      this.ws.on('open', () => {
        log.info('SYNCRO_CLIENT', 'Connected to SyncRo');
        this.connected = true;
        this.reconnectAttempts = 0;
        
        // Heartbeat keep-alive. syncro.exe's server requires an APPLICATION-LEVEL
        // {"type":"pong"} message to consider the connection alive. A raw WebSocket
        // pong frame (which `ws` sends automatically) is ignored by the server, which
        // is why the link was previously dropped after ~30-60s. We both reply to the
        // server's raw ping frame with an app-level pong AND send one periodically as
        // a safety net.
        const sendAppPong = () => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            try { this.ws.send(JSON.stringify({ type: 'pong' })); } catch (e) {}
          }
        };
        this.pingInterval = setInterval(sendAppPong, 15000);
        
        settleResolve();
      });

      // The server sends a raw WebSocket ping frame; respond with an app-level pong.
      this.ws.on('ping', () => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          try { this.ws.send(JSON.stringify({ type: 'pong' })); } catch (e) {}
        }
      });

      this.ws.on('error', (error) => {
        log.error('SYNCRO_CLIENT', 'Connection error:', error.message);
        this.connected = false;
        if (this.pingInterval) clearInterval(this.pingInterval);
        if (this.reconnectAttempts === 0) {
          settleReject(error);
        }
      });

      this.ws.on('close', (code, reason) => {
        log.warn('SYNCRO_CLIENT', `Connection closed (code: ${code}, reason: ${reason || 'none'})`);
        this.connected = false;
        if (this.pingInterval) clearInterval(this.pingInterval);
        settleReject(new Error(`SyncRo connection closed before open (code: ${code})`));
      });

      this.ws.on('message', (data) => {
        try {
          const message = JSON.parse(data.toString());
          log.info('SYNCRO_CLIENT', `Received: ${message.type}`, JSON.stringify(message));
        } catch (err) {
          log.error('SYNCRO_CLIENT', 'Failed to parse message:', err.message);
        }
      });
    });
  }

  async reconnect() {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      log.error('SYNCRO_CLIENT', 'Max reconnection attempts reached');
      return false;
    }

    this.reconnectAttempts++;
    const delay = this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1);
    log.info('SYNCRO_CLIENT', `Reconnection attempt ${this.reconnectAttempts}/${this.maxReconnectAttempts} in ${delay}ms`);

    await new Promise(resolve => setTimeout(resolve, delay));

    try {
      await this.connect();
      return true;
    } catch (error) {
      return this.reconnect();
    }
  }

  send(message) {
    if (!this.connected || !this.ws) {
      log.warn('SYNCRO_CLIENT', `Cannot send message (${message.type}): not connected (connected: ${this.connected}, ws: ${!!this.ws})`);
      return false;
    }

    try {
      const payload = JSON.stringify(message);
      log.info('SYNCRO_CLIENT', `Sending: ${message.type}`, payload);
      this.ws.send(payload);
      return true;
    } catch (error) {
      log.error('SYNCRO_CLIENT', `Failed to send ${message.type}:`, error.message);
      return false;
    }
  }

  async pause() {
    log.info('SYNCRO_CLIENT', 'Pausing SyncRo file watcher...');
    const success = this.send({ type: 'pause' });
    if (success) {
      await new Promise(resolve => setTimeout(resolve, 500));
      log.info('SYNCRO_CLIENT', 'SyncRo paused successfully');
    } else {
      log.warn('SYNCRO_CLIENT', 'SyncRo pause failed - not connected');
    }
    return success;
  }

  resume() {
    log.info('SYNCRO_CLIENT', 'Resuming SyncRo file watcher...');
    const success = this.send({ type: 'resume' });
    if (success) {
      log.info('SYNCRO_CLIENT', 'SyncRo resume message sent');
    } else {
      log.warn('SYNCRO_CLIENT', 'SyncRo resume failed - not connected');
    }
    return success;
  }

  resumeWithFullSync() {
    log.info('SYNCRO_CLIENT', 'Resuming SyncRo with full sync...');
    const success = this.send({ type: 'resumeWithFullSync' });
    if (success) {
      log.info('SYNCRO_CLIENT', 'SyncRo resumeWithFullSync message sent');
    } else {
      log.warn('SYNCRO_CLIENT', 'SyncRo resumeWithFullSync failed - not connected');
    }
    return success;
  }

  disconnect() {
    if (this.ws) {
      log.info('SYNCRO_CLIENT', 'Disconnecting from SyncRo...');
      this.ws.close();
      this.ws = null;
      this.connected = false;
      log.info('SYNCRO_CLIENT', 'Disconnected from SyncRo');
    } else {
      log.info('SYNCRO_CLIENT', 'Already disconnected');
    }
  }

  shutdown() {
    log.info('SYNCRO_CLIENT', 'Shutting down SyncRo client...');
    if (this.pingInterval) {
      clearInterval(this.pingInterval);
      this.pingInterval = null;
    }
    this.disconnect();
  }

  isConnected() {
    return this.connected;
  }
}

module.exports = { SyncRoClient };
