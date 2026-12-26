const multer = require("multer");
const path = require("path");
const crypto = require("crypto");

const TYPES = {
  image: /\.(jpe?g|png|webp|gif|heic|heif)$/i,
  video: /\.(mp4|mov|webm|mkv|m4v)$/i,
};

module.exports = (folder, kind = "image", maxMb = 15) =>
  multer({
    storage: multer.diskStorage({
      destination: folder, // created automatically if missing
      filename: (req, file, cb) =>
        cb(
          null,
          crypto.randomUUID() + path.extname(file.originalname).toLowerCase(),
        ),
    }),
    limits: { fileSize: maxMb * 1024 * 1024 },
    fileFilter: (req, file, cb) =>
      TYPES[kind].test(file.originalname)
        ? cb(null, true)
        : cb(
            Object.assign(new Error(`Only ${kind} files are allowed`), {
              status: 400,
            }),
          ),
  });
