FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production DB_PATH=/data/kiosk.db
VOLUME /data
EXPOSE 3000
CMD ["node","server.js"]
