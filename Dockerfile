FROM node:20-alpine
WORKDIR /app
COPY package.json server.js index.html ./
COPY bot ./bot
RUN mkdir -p /app/data
ENV NODE_ENV=production
ENV PORT=8000
EXPOSE 8000
CMD ["node", "server.js"]
