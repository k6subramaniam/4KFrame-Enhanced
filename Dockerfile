# 4KFrame Enhanced — backend image (also serves the built display + admin SPAs).
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json* ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY display/package.json display/
COPY admin/package.json admin/
# Node 22 has no tfjs-node prebuilt addon, so node-gyp needs the standard Debian toolchain.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && npm install \
    && apt-get purge -y --auto-remove python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY . .
RUN mkdir -p server/models/face \
    && cp node_modules/@vladmandic/face-api/model/tiny_face_detector_model* \
          node_modules/@vladmandic/face-api/model/face_landmark_68_model* \
          node_modules/@vladmandic/face-api/model/face_recognition_model* server/models/face/ \
    && npm run build

FROM node:22-bookworm-slim AS runtime
# ffmpeg powers video posters/transcoding; openssl self-signs the HTTPS cert on first boot.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg openssl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
# Production has a 9 GB container limit; leave headroom for native media processing.
ENV NODE_OPTIONS="--max-old-space-size=4096"
ENV FRAME_DATA_DIR=/data
# Leave CPU capacity for playback and admin while analyzing the library.
ENV TF_NUM_INTRAOP_THREADS=1 TF_NUM_INTEROP_THREADS=1
COPY --from=build /app .
EXPOSE 9095 9096
CMD ["node", "server/dist/index.js"]
