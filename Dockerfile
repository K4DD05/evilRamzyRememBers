FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
ENV NODE_ENV=production DATA_DIR=/data
RUN mkdir -p /data
VOLUME ["/data"]
CMD ["node", "src/index.js"]
