const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const JSZip = require('jszip');
const { DOMParser } = require('@xmldom/xmldom');

const app = express();
const PORT = process.env.PORT || 3000;

// Ensure directories exist
const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Middleware
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// File upload config — preserve original filename with timestamp prefix
const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: function (req, file, cb) {
    var ts = Date.now();
    var ext = path.extname(file.originalname);
    var name = Buffer.from(file.originalname, 'latin1').toString('utf8');
    name = path.basename(name, path.extname(name)).replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, '_');
    cb(null, ts + '_' + name + ext);
  }
});
const upload = multer({ storage: storage, limits: { fileSize: 10 * 1024 * 1024 } });

// State file path
var STATE_FILE = path.join(DATA_DIR, 'state.json');
var FILES_LIST = path.join(DATA_DIR, 'files.json');

// ===== API: State =====
app.get('/api/state', function (req, res) {
  try {
    if (fs.existsSync(STATE_FILE)) {
      var data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      res.json(data);
    } else {
      res.json(null);
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/state', function (req, res) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(req.body), 'utf8');
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== API: File Upload & Parse =====
app.post('/api/upload', upload.single('file'), function (req, res) {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  var filePath = req.file.path;
  var originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  var ext = path.extname(originalName).toLowerCase();

  var parsePromise;
  if (ext === '.docx' || ext === '.doc') {
    parsePromise = parseDocxFile(filePath);
  } else {
    var text = fs.readFileSync(filePath, 'utf8');
    parsePromise = Promise.resolve(parseTextWords(text));
  }

  parsePromise.then(function (words) {
    // Save parsed words alongside the file
    fs.writeFileSync(filePath + '.words.json', JSON.stringify(words), 'utf8');

    var fileInfo = {
      id: req.file.filename,
      originalName: originalName,
      uploadDate: Date.now(),
      wordCount: words.length
    };

    // Append to files list
    var filesList = [];
    if (fs.existsSync(FILES_LIST)) {
      filesList = JSON.parse(fs.readFileSync(FILES_LIST, 'utf8'));
    }
    filesList.push(fileInfo);
    fs.writeFileSync(FILES_LIST, JSON.stringify(filesList), 'utf8');

    res.json({ words: words, fileInfo: fileInfo });
  }).catch(function (e) {
    res.status(500).json({ error: e.message });
  });
});

// List uploaded files
app.get('/api/files', function (req, res) {
  try {
    if (fs.existsSync(FILES_LIST)) {
      res.json(JSON.parse(fs.readFileSync(FILES_LIST, 'utf8')));
    } else {
      res.json([]);
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Load words from a previously uploaded file
app.get('/api/files/:id/words', function (req, res) {
  try {
    var wordsFile = path.join(UPLOADS_DIR, req.params.id + '.words.json');
    if (fs.existsSync(wordsFile)) {
      res.json(JSON.parse(fs.readFileSync(wordsFile, 'utf8')));
    } else {
      res.status(404).json({ error: 'File not found' });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== DOCX Parsing =====
function parseDocxFile(filePath) {
  var data = fs.readFileSync(filePath);
  return JSZip.loadAsync(data).then(function (zip) {
    var docXml = zip.file('word/document.xml');
    if (!docXml) throw new Error('Invalid docx file');
    return docXml.async('string');
  }).then(function (xmlStr) {
    var parser = new DOMParser();
    var xmlDoc = parser.parseFromString(xmlStr, 'application/xml');
    var ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
    var words = [];

    // Extract from tables
    var tables = xmlDoc.getElementsByTagNameNS(ns, 'tbl');
    for (var t = 0; t < tables.length; t++) {
      var trs = tables[t].getElementsByTagNameNS(ns, 'tr');
      for (var r = 0; r < trs.length; r++) {
        var cells = [];
        var children = trs[r].childNodes;
        for (var c = 0; c < children.length; c++) {
          if (children[c].localName === 'tc') {
            cells.push(getXmlText(children[c], ns));
          }
        }
        if (cells.length >= 2 && cells[0] && cells[1]) {
          if (isHeaderRow(cells[0], cells[1])) continue;
          words.push({
            word: cells[0],
            phonetic: cells.length >= 3 ? cells[1] : '',
            definition: cells.length >= 3 ? cells[2] : cells[1]
          });
        }
      }
    }

    // Fallback: paragraphs
    if (words.length === 0) {
      var body = xmlDoc.getElementsByTagNameNS(ns, 'body')[0];
      if (body) {
        var paras = body.getElementsByTagNameNS(ns, 'p');
        var lines = [];
        for (var p = 0; p < paras.length; p++) {
          var txt = getXmlText(paras[p], ns);
          if (txt) lines.push(txt);
        }
        return parseTextWords(lines.join('\n'));
      }
    }

    return words;
  });
}

function getXmlText(el, ns) {
  var texts = el.getElementsByTagNameNS(ns, 't');
  var result = '';
  for (var i = 0; i < texts.length; i++) {
    result += texts[i].textContent;
  }
  return result.trim();
}

function isHeaderRow(col1, col2) {
  var w = col1.toLowerCase().trim();
  var enHeaders = ['english', 'word', 'words', 'vocabulary', 'term', 'spelling'];
  if (enHeaders.indexOf(w) >= 0) return true;
  var d = col2.trim();
  var zhHeaders = ['中文翻译', '中文释义', '释义', '翻译', '中文', '定义', 'definition', 'translation', 'meaning'];
  if (zhHeaders.indexOf(d) >= 0) return true;
  return false;
}

// ===== Text Word Parsing (same logic as frontend) =====
function parseTextWords(text) {
  var lines = text.split(/\r?\n/);
  var words = [];
  for (var i = 0; i < lines.length; i++) {
    var trimmed = lines[i].trim();
    if (!trimmed || trimmed.charAt(0) === '#' || trimmed.indexOf('//') === 0) continue;

    var parts;
    if (trimmed.indexOf('\t') >= 0) {
      parts = trimmed.split('\t');
    } else if (trimmed.indexOf('|') >= 0) {
      parts = trimmed.split('|');
    } else {
      parts = trimmed.split(/,(.+)/);
      if (parts.length === 3) {
        var rest = parts[1];
        var secondSplit = rest.split(/,(.+)/);
        parts = [parts[0], secondSplit[0], secondSplit[1] || ''];
      }
    }

    parts = parts.map(function (p) { return p.trim(); }).filter(Boolean);
    if (parts.length >= 1 && parts[0]) {
      var entry = {
        word: parts[0],
        phonetic: parts.length >= 2 ? parts[1] : '',
        definition: parts.length >= 3 ? parts.slice(2).join(', ') : (parts.length === 2 ? parts[1] : '')
      };
      if (parts.length === 2) {
        var second = parts[1];
        if (/^[/\[]/.test(second) || /[ˈˌəæɑɔɪʊʃʒθðŋ]/.test(second)) {
          entry.phonetic = second;
          entry.definition = '';
        } else {
          entry.phonetic = '';
          entry.definition = second;
        }
      }
      words.push(entry);
    }
  }
  return words;
}

app.listen(PORT, function () {
  console.log('Vocab server running on http://localhost:' + PORT);
});
