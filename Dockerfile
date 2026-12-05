# Perpy — AI perps bot. Runs in paper mode unless config.js says otherwise.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production DASHBOARD_HOST=0.0.0.0 PORT=8787

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .
# Everything the bot remembers (trades, strategies, price history, paper balance) lives in /app/data — mount a volume there.
RUN mkdir -p /app/data && chown -R node:node /app
USER node
VOLUME /app/data
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/main.js"]
