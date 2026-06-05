(function () {
  'use strict';

  // ========== Constants ==========
  const REVIEW_INTERVALS = {
    3: 12 * 3600000,       // 12 hours
    4: 1 * 86400000,       // 1 day
    5: 2 * 86400000,       // 2 days
    6: 4 * 86400000,       // 4 days
    7: 7 * 86400000,       // 7 days
    8: 15 * 86400000,      // 15 days
    9: 30 * 86400000,      // 30 days (~1 month)
  };

  const CYCLE_LABELS = {
    3: '第3周期 (12小时)',
    4: '第4周期 (1天)',
    5: '第5周期 (2天)',
    6: '第6周期 (4天)',
    7: '第7周期 (7天)',
    8: '第8周期 (15天)',
    9: '第9周期 (1个月)',
  };

  const GROUPS_PER_BATCH = 5;
  const STORAGE_KEY = 'vocab_ebbinghaus_v1';

  // ========== State ==========
  let state = loadState();

  // ========== DOM References ==========
  const $ = (id) => document.getElementById(id);

  // ========== Storage ==========
  function saveState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      console.error('Save failed:', e);
    }
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {
      console.error('Load failed:', e);
    }
    return createEmptyState();
  }

  function createEmptyState() {
    return {
      words: [],
      settings: { portionCount: 10 },
      portions: [],
      session: null,
    };
  }

  // ========== Word Parsing ==========
  function parseWords(text) {
    const lines = text.split(/\r?\n/);
    const words = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

      let parts;
      if (trimmed.includes('\t')) {
        parts = trimmed.split('\t');
      } else if (trimmed.includes('|')) {
        parts = trimmed.split('|');
      } else {
        parts = trimmed.split(/,(.+)/);
        if (parts.length === 3) {
          const rest = parts[1];
          const secondSplit = rest.split(/,(.+)/);
          parts = [parts[0], secondSplit[0], secondSplit[1] || ''];
        }
      }

      parts = parts.map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 1 && parts[0]) {
        words.push({
          word: parts[0],
          phonetic: parts.length >= 2 ? parts[1] : '',
          definition: parts.length >= 3 ? parts.slice(2).join(', ') : (parts.length === 2 ? parts[1] : ''),
        });
        if (parts.length === 2) {
          const second = parts[1];
          if (/^[/\[]/.test(second) || /[ˈˌəæɑɔɪʊʃʒθðŋ]/.test(second)) {
            words[words.length - 1].phonetic = second;
            words[words.length - 1].definition = '';
          } else {
            words[words.length - 1].phonetic = '';
            words[words.length - 1].definition = second;
          }
        }
      }
    }
    return words;
  }

  // ========== Portion Management ==========
  function createPortions(wordCount, portionCount) {
    const portions = [];
    const wordsPerPortion = Math.ceil(wordCount / portionCount);

    for (let i = 0; i < portionCount; i++) {
      const start = i * wordsPerPortion;
      const end = Math.min(start + wordsPerPortion, wordCount);
      if (start >= wordCount) break;

      const indices = [];
      for (let j = start; j < end; j++) indices.push(j);

      portions.push({
        id: i,
        wordIndices: indices,
        status: 'pending',
        startedAt: null,
        currentCycle: 0,
        nextReviewAt: null,
      });
    }
    return portions;
  }

  // ========== Session Management ==========

  // --- Learning session (dynamic grouping) ---
  // Session state for learning:
  //   type: 'learning'
  //   phase: 'learn_new' | 'review_single' | 'review_batch'
  //   completedGroups: [[wordIndex, ...], ...]
  //   remainingWords: [wordIndex, ...]
  //   batchStartIndex: number (group index where current batch of 5 started)
  //   showingTransition: boolean
  //   queue: [wordIndex, ...]
  //   currentQueueIndex: number

  function startLearning(portionId) {
    const portion = state.portions[portionId];

    state.session = {
      portionId: portionId,
      type: 'learning',
      cycle: 1,
      phase: 'learn_new',
      completedGroups: [],
      remainingWords: portion.wordIndices.slice(),
      batchStartIndex: 0,
      showingTransition: false,
      queue: portion.wordIndices.slice(),
      currentQueueIndex: 0,
    };

    portion.status = 'learning';
    portion.startedAt = Date.now();
    portion.currentCycle = 1;

    saveState();
    showView('session');
    renderSession();
  }

  function startReview(portionId) {
    const portion = state.portions[portionId];
    const shuffled = portion.wordIndices.slice();
    shuffleArray(shuffled);

    state.session = {
      portionId: portionId,
      type: 'review',
      cycle: portion.currentCycle,
      phase: 'review',
      completedGroups: null,
      remainingWords: null,
      batchStartIndex: 0,
      showingTransition: false,
      queue: shuffled,
      currentQueueIndex: 0,
    };

    saveState();
    showView('session');
    renderSession();
  }

  function resumeSession() {
    if (!state.session) return;
    showView('session');
    renderSession();
  }

  function getCurrentWord() {
    if (!state.session) return null;
    const wi = state.session.queue[state.session.currentQueueIndex];
    return state.words[wi];
  }

  function isLearnNewPhase() {
    return state.session && state.session.type === 'learning' && state.session.phase === 'learn_new';
  }

  function isReviewPhase() {
    if (!state.session) return false;
    if (state.session.type === 'review') return true;
    return state.session.phase === 'review_single' || state.session.phase === 'review_batch';
  }

  // --- Next word ---
  function nextWord() {
    if (!state.session) return;
    const s = state.session;

    if (s.type === 'learning' && s.phase === 'learn_new') {
      // During learn_new, "Next" advances through new words
      s.currentQueueIndex++;
      if (s.currentQueueIndex >= s.queue.length) {
        // All remaining words exhausted — auto finalize group
        finalizeGroup();
        return;
      }
      saveState();
      renderWordCard();
      return;
    }

    // Review phases (review_single, review_batch, or review session)
    s.currentQueueIndex++;
    if (s.currentQueueIndex >= s.queue.length) {
      if (s.type === 'learning') {
        handleLearningPhaseComplete();
      } else {
        completeReview();
      }
      return;
    }

    saveState();
    renderWordCard();
  }

  // --- End group (user clicks "结束本组") ---
  function finalizeGroup() {
    const s = state.session;
    // All words seen so far in this learn_new phase form the group
    var group = s.queue.slice(0, s.currentQueueIndex + 1);
    s.completedGroups.push(group);
    s.remainingWords = s.queue.slice(s.currentQueueIndex + 1);

    // Show transition → then review this group
    s.showingTransition = true;
    saveState();
    showPhaseTransition();
  }

  // --- Determine what comes next after current phase ---
  function determineNextPhase() {
    var s = state.session;
    if (s.phase === 'learn_new') {
      return 'review_single';
    }
    if (s.phase === 'review_single') {
      var groupsInBatch = s.completedGroups.length - s.batchStartIndex;
      var hasRemaining = s.remainingWords.length > 0;
      if (groupsInBatch >= GROUPS_PER_BATCH) return 'review_batch';
      if (!hasRemaining && groupsInBatch > 1) return 'review_batch';
      if (!hasRemaining) return 'complete';
      return 'learn_new';
    }
    if (s.phase === 'review_batch') {
      if (s.remainingWords.length > 0) return 'learn_new';
      return 'complete';
    }
    return 'complete';
  }

  // --- Called when a review queue (single or batch) is exhausted ---
  function handleLearningPhaseComplete() {
    var s = state.session;
    s.showingTransition = true;
    saveState();
    showPhaseTransition();
  }

  // --- Continue to the next phase after transition ---
  function continueToNextPhase() {
    var s = state.session;
    var next = determineNextPhase();
    s.showingTransition = false;

    if (next === 'review_single') {
      var lastGroup = s.completedGroups[s.completedGroups.length - 1];
      s.phase = 'review_single';
      s.queue = lastGroup.slice();
      s.currentQueueIndex = 0;
    } else if (next === 'review_batch') {
      var batchGroups = s.completedGroups.slice(s.batchStartIndex);
      s.phase = 'review_batch';
      s.queue = [].concat.apply([], batchGroups); // flat
      s.currentQueueIndex = 0;
    } else if (next === 'learn_new') {
      if (s.phase === 'review_batch') {
        s.batchStartIndex = s.completedGroups.length;
      }
      s.phase = 'learn_new';
      s.queue = s.remainingWords.slice();
      s.currentQueueIndex = 0;
    } else {
      completeLearning();
      return;
    }

    saveState();
    $('step-transition').classList.add('hidden');
    $('word-card').classList.remove('hidden');
    renderSession();
  }

  function markWord() {
    if (!state.session) return;
    var current = state.session.queue[state.session.currentQueueIndex];
    state.session.queue.push(current);
    saveState();
    showMarkFeedback();
  }

  function completeLearning() {
    var portion = state.portions[state.session.portionId];
    portion.status = 'reviewing';
    portion.currentCycle = 3;
    portion.nextReviewAt = portion.startedAt + REVIEW_INTERVALS[3];
    state.session = null;
    saveState();
    showSessionComplete('已完成第1、2周期的学习与即时复习。', '下次复习：12小时后');
  }

  function completeReview() {
    var portion = state.portions[state.session.portionId];
    var cycle = state.session.cycle;

    if (cycle >= 9) {
      portion.status = 'completed';
      portion.nextReviewAt = null;
      state.session = null;
      saveState();
      showSessionComplete('恭喜！这份单词全部9个周期已完成！', '');
    } else {
      var nextCycle = cycle + 1;
      portion.currentCycle = nextCycle;
      portion.nextReviewAt = portion.startedAt + REVIEW_INTERVALS[nextCycle];
      state.session = null;
      saveState();
      var nextLabel = CYCLE_LABELS[nextCycle] || '';
      showSessionComplete(CYCLE_LABELS[cycle] + ' 复习完成！', '下次复习：' + nextLabel);
    }
  }

  // ========== UI: View Management ==========
  function showView(viewName) {
    document.querySelectorAll('.view').forEach(function (v) { v.classList.remove('active'); });
    $('view-' + viewName).classList.add('active');

    if (viewName === 'dashboard') renderDashboard();
    if (viewName === 'session') renderSession();
  }

  // ========== UI: Setup View ==========
  var parsedWords = [];

  function handleWordInput() {
    var fileText = $('word-input').value;
    parsedWords = parseWords(fileText);
    updateParseInfo();
  }

  function updateParseInfo() {
    var count = parsedWords.length;
    $('word-count-display').textContent = count;

    if (count > 0) {
      $('parse-info').classList.remove('hidden');
      $('btn-import').disabled = false;
      updatePortionPreview();
    } else {
      $('parse-info').classList.add('hidden');
      $('btn-import').disabled = true;
      $('portion-preview').classList.add('hidden');
    }
  }

  function updatePortionPreview() {
    var count = parsedWords.length;
    var portions = parseInt($('portion-count').value) || 1;
    var perPortion = Math.ceil(count / portions);

    $('portion-preview').textContent = '每份约 ' + perPortion + ' 个单词';
    $('portion-preview').classList.remove('hidden');
  }

  function handleImport() {
    if (parsedWords.length === 0) return;

    var portionCount = Math.max(1, parseInt($('portion-count').value) || 10);

    state.words = parsedWords;
    state.settings = { portionCount: portionCount };
    state.portions = createPortions(parsedWords.length, portionCount);
    state.session = null;

    saveState();
    showView('dashboard');
  }

  // ========== UI: Dashboard ==========
  function renderDashboard() {
    $('today-date').textContent = formatDateFull(new Date());
    renderStats();
    renderResume();
    renderLearnSection();
    renderReviewSection();
    renderUpcoming();

    var allDone = state.portions.length > 0 && state.portions.every(function (p) { return p.status === 'completed'; });
    $('all-complete').classList.toggle('hidden', !allDone);
  }

  function renderStats() {
    var total = state.portions.length;
    var completed = state.portions.filter(function (p) { return p.status === 'completed'; }).length;
    var inProgress = state.portions.filter(function (p) { return p.status === 'learning' || p.status === 'reviewing'; }).length;
    var pending = state.portions.filter(function (p) { return p.status === 'pending'; }).length;

    $('stats-bar').innerHTML =
      '<div class="stat-item"><div class="stat-value">' + total + '</div><div class="stat-label">总份数</div></div>' +
      '<div class="stat-item"><div class="stat-value">' + completed + '</div><div class="stat-label">已完成</div></div>' +
      '<div class="stat-item"><div class="stat-value">' + inProgress + '</div><div class="stat-label">进行中</div></div>' +
      '<div class="stat-item"><div class="stat-value">' + pending + '</div><div class="stat-label">待学习</div></div>';
  }

  function renderResume() {
    var section = $('resume-section');
    if (!state.session) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    var s = state.session;

    $('resume-title').textContent = '第' + (s.portionId + 1) + '份';

    if (s.type === 'learning') {
      var phaseLabel = getPhaseLabel(s);
      $('resume-desc').textContent = '学习中 · ' + phaseLabel +
        ' · ' + (s.currentQueueIndex + 1) + '/' + s.queue.length;
    } else {
      $('resume-desc').textContent = CYCLE_LABELS[s.cycle] + ' 复习中 · ' +
        (s.currentQueueIndex + 1) + '/' + s.queue.length;
    }
  }

  function getPhaseLabel(s) {
    var groupNum = s.completedGroups ? s.completedGroups.length : 0;
    if (s.phase === 'learn_new') return '学习 第' + (groupNum + 1) + '组';
    if (s.phase === 'review_single') return '复习 第' + groupNum + '组';
    if (s.phase === 'review_batch') {
      var bStart = s.batchStartIndex + 1;
      return '复习 第' + bStart + '-' + groupNum + '组';
    }
    return '';
  }

  function renderLearnSection() {
    var section = $('learn-section');
    var cardsDiv = $('learn-cards');

    var nextPending = state.portions.find(function (p) { return p.status === 'pending'; });

    if (!nextPending) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    var p = nextPending;
    cardsDiv.innerHTML =
      '<div class="card task-card">' +
        '<div class="task-header">' +
          '<span class="task-badge badge-learn">新学</span>' +
          '<span class="task-title">第' + (p.id + 1) + '份</span>' +
        '</div>' +
        '<p class="task-desc">' + p.wordIndices.length + ' 个单词</p>' +
        '<button class="btn btn-primary btn-block btn-sm" onclick="window._startLearn(' + p.id + ')">开始学习</button>' +
      '</div>';
  }

  function renderReviewSection() {
    var section = $('review-section');
    var cardsDiv = $('review-cards');
    var now = Date.now();

    var duePortions = state.portions.filter(function (p) {
      return p.status === 'reviewing' && p.nextReviewAt && p.nextReviewAt <= now;
    });

    if (duePortions.length === 0) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    cardsDiv.innerHTML = duePortions.map(function (p) {
      return '<div class="card task-card">' +
        '<div class="task-header">' +
          '<span class="task-badge badge-review">复习</span>' +
          '<span class="task-title">第' + (p.id + 1) + '份 · ' + CYCLE_LABELS[p.currentCycle] + '</span>' +
        '</div>' +
        '<p class="task-desc">' + p.wordIndices.length + ' 个单词 · 打乱顺序</p>' +
        '<button class="btn btn-primary btn-block btn-sm" onclick="window._startReview(' + p.id + ')">开始复习</button>' +
      '</div>';
    }).join('');
  }

  function renderUpcoming() {
    var section = $('upcoming-section');
    var listDiv = $('upcoming-list');
    var now = Date.now();

    var upcoming = state.portions
      .filter(function (p) { return p.status === 'reviewing' && p.nextReviewAt && p.nextReviewAt > now; })
      .sort(function (a, b) { return a.nextReviewAt - b.nextReviewAt; })
      .slice(0, 8);

    if (upcoming.length === 0) {
      section.classList.add('hidden');
      return;
    }

    section.classList.remove('hidden');
    listDiv.innerHTML = upcoming.map(function (p) {
      return '<div class="upcoming-item">' +
        '<span>第' + (p.id + 1) + '份 · ' + CYCLE_LABELS[p.currentCycle] + '</span>' +
        '<span class="upcoming-date">' + formatRelativeDate(p.nextReviewAt) + '</span>' +
      '</div>';
    }).join('');
  }

  // ========== UI: Session ==========
  function renderSession() {
    if (!state.session) return;
    var s = state.session;

    // Title
    if (s.type === 'learning') {
      $('session-title').textContent = '第' + (s.portionId + 1) + '份 · 学习';
      $('session-step').textContent = getPhaseLabel(s);
    } else {
      $('session-title').textContent = '第' + (s.portionId + 1) + '份 · 复习';
      $('session-step').textContent = CYCLE_LABELS[s.cycle] || '';
    }

    // If showing transition, render it
    if (s.showingTransition) {
      $('word-card').classList.add('hidden');
      $('session-complete').classList.add('hidden');
      showPhaseTransition();
      return;
    }

    // Ensure correct panels visible
    $('step-transition').classList.add('hidden');
    $('session-complete').classList.add('hidden');
    $('word-card').classList.remove('hidden');

    renderWordCard();
  }

  function renderWordCard() {
    if (!state.session) return;
    var s = state.session;

    // Count / progress
    var pos = s.currentQueueIndex + 1;
    var total = s.queue.length;
    $('session-count').textContent = pos + ' / ' + total;

    // Progress bar
    var progressPct;
    if (s.type === 'learning') {
      var portion = state.portions[s.portionId];
      var totalWords = portion.wordIndices.length;
      var learnedWords = totalWords - s.remainingWords.length;
      progressPct = (learnedWords / totalWords) * 100;
    } else {
      progressPct = (s.currentQueueIndex / total) * 100;
    }
    $('progress-fill').style.width = Math.min(progressPct, 100) + '%';

    // Step label
    if (s.type === 'learning') {
      $('session-step').textContent = getPhaseLabel(s);
    }

    // Word
    var word = getCurrentWord();
    if (!word) return;

    $('word-text').textContent = word.word;
    $('word-phonetic').textContent = word.phonetic || '';
    $('definition-text').textContent = word.definition || '';

    // Definition visibility: show during learn_new, hide during review
    if (isLearnNewPhase()) {
      $('definition-mask').classList.add('hidden');
      $('definition-text').classList.remove('hidden');
    } else {
      $('definition-mask').classList.remove('hidden');
      $('definition-text').classList.add('hidden');
    }

    // Button visibility: learn_new shows "结束本组", review shows "标记复习"
    var btnMark = $('btn-mark');
    var btnEndGroup = $('btn-end-group');
    if (isLearnNewPhase()) {
      btnMark.classList.add('hidden');
      btnEndGroup.classList.remove('hidden');
    } else {
      btnMark.classList.remove('hidden');
      btnEndGroup.classList.add('hidden');
      btnMark.textContent = '标记复习';
      btnMark.classList.remove('marked');
    }
  }

  // ========== UI: Phase Transition ==========
  function showPhaseTransition() {
    var s = state.session;
    var next = determineNextPhase();
    var groupNum = s.completedGroups.length;

    var completeText = '';
    var nextText = '';

    if (s.phase === 'learn_new') {
      var groupSize = s.completedGroups[groupNum - 1].length;
      completeText = '第' + groupNum + '组 学习完成（' + groupSize + '个单词）';
      nextText = '下一步：复习 第' + groupNum + '组';
    } else if (s.phase === 'review_single') {
      completeText = '第' + groupNum + '组 复习完成';
      if (next === 'review_batch') {
        nextText = '下一步：复习 第' + (s.batchStartIndex + 1) + '-' + groupNum + '组';
      } else if (next === 'learn_new') {
        nextText = '下一步：学习新一组';
      }
    } else if (s.phase === 'review_batch') {
      completeText = '第' + (s.batchStartIndex + 1) + '-' + groupNum + '组 批次复习完成';
      if (next === 'learn_new') {
        nextText = '下一步：学习新一组';
      }
    }

    $('word-card').classList.add('hidden');
    $('step-transition').classList.remove('hidden');
    $('step-complete-text').textContent = completeText;
    $('step-next-text').textContent = nextText;
  }

  function showSessionComplete(title, subtitle) {
    $('word-card').classList.add('hidden');
    $('step-transition').classList.add('hidden');
    $('session-complete').classList.remove('hidden');

    $('complete-title').textContent = title;
    $('complete-message').textContent = subtitle;

    $('progress-fill').style.width = '100%';
    $('session-count').textContent = '';
    $('session-step').textContent = '';
  }

  function showMarkFeedback() {
    var btn = $('btn-mark');
    btn.textContent = '已标记';
    btn.classList.add('marked');
    setTimeout(function () {
      btn.textContent = '标记复习';
      btn.classList.remove('marked');
    }, 600);
  }

  // ========== UI: Definition Reveal ==========
  function toggleDefinition() {
    var mask = $('definition-mask');
    var text = $('definition-text');
    if (!mask.classList.contains('hidden')) {
      mask.classList.add('hidden');
      text.classList.remove('hidden');
    }
  }

  // ========== Utilities ==========
  function shuffleArray(arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
    }
    return arr;
  }

  function formatDateFull(date) {
    var y = date.getFullYear();
    var m = date.getMonth() + 1;
    var d = date.getDate();
    var weekdays = ['日', '一', '二', '三', '四', '五', '六'];
    return y + '年' + m + '月' + d + '日 星期' + weekdays[date.getDay()];
  }

  function formatRelativeDate(timestamp) {
    var now = Date.now();
    var diff = timestamp - now;
    if (diff <= 0) return '现在';

    var hours = diff / 3600000;
    if (hours < 1) return Math.ceil(diff / 60000) + '分钟后';
    if (hours < 24) return Math.ceil(hours) + '小时后';

    var days = Math.ceil(hours / 24);
    if (days === 1) return '明天';
    if (days === 2) return '后天';
    if (days <= 7) return days + '天后';

    var date = new Date(timestamp);
    return (date.getMonth() + 1) + '月' + date.getDate() + '日';
  }

  function handleReset() {
    if (!confirm('确定要重置所有数据吗？此操作不可撤销。')) return;
    localStorage.removeItem(STORAGE_KEY);
    state = createEmptyState();
    parsedWords = [];
    $('word-input').value = '';
    $('file-name').textContent = '';
    $('parse-info').classList.add('hidden');
    $('portion-preview').classList.add('hidden');
    $('btn-import').disabled = true;
    showView('setup');
  }

  function handleBack() {
    showView('dashboard');
  }

  // ========== Global Callbacks (for inline onclick) ==========
  window._startLearn = function (id) {
    if (state.session) {
      if (!confirm('当前有未完成的任务，开始新任务将丢弃进度。继续？')) return;
      state.session = null;
    }
    startLearning(id);
  };

  window._startReview = function (id) {
    if (state.session) {
      if (!confirm('当前有未完成的任务，开始新任务将丢弃进度。继续？')) return;
      state.session = null;
    }
    startReview(id);
  };

  // ========== File Reading ==========
  function isDocxFile(file) {
    var name = file.name.toLowerCase();
    return name.endsWith('.docx') || name.endsWith('.doc');
  }

  // Extract text from a docx XML element (all <w:t> descendants)
  function getXmlElementText(el, ns) {
    var texts = el.getElementsByTagNameNS(ns, 't');
    var result = '';
    for (var i = 0; i < texts.length; i++) {
      result += texts[i].textContent;
    }
    return result.trim();
  }

  // Check if a table row looks like a header (exact match on column values)
  function isHeaderRow(col1, col2) {
    var w = col1.toLowerCase().trim();
    var enHeaders = ['english', 'word', 'words', 'vocabulary', 'term', 'spelling'];
    for (var i = 0; i < enHeaders.length; i++) {
      if (w === enHeaders[i]) return true;
    }
    var d = col2.trim();
    var zhHeaders = ['中文翻译', '中文释义', '释义', '翻译', '中文', '定义', 'definition', 'translation', 'meaning'];
    for (var j = 0; j < zhHeaders.length; j++) {
      if (d === zhHeaders[j]) return true;
    }
    return false;
  }

  // Parse a .docx file (ZIP of XML) and extract words from tables or paragraphs
  function parseDocxArrayBuffer(arrayBuffer) {
    if (typeof JSZip === 'undefined') {
      return Promise.reject(new Error('JSZip 未加载，请检查网络连接。'));
    }
    return JSZip.loadAsync(arrayBuffer).then(function (zip) {
      var docFile = zip.file('word/document.xml');
      if (!docFile) throw new Error('无效的 docx 文件');
      return docFile.async('string');
    }).then(function (xmlStr) {
      var parser = new DOMParser();
      var xmlDoc = parser.parseFromString(xmlStr, 'application/xml');
      var ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
      var words = [];

      // Try extracting from tables first
      var tables = xmlDoc.getElementsByTagNameNS(ns, 'tbl');
      for (var t = 0; t < tables.length; t++) {
        var trs = tables[t].getElementsByTagNameNS(ns, 'tr');
        for (var r = 0; r < trs.length; r++) {
          // Get direct <w:tc> children of this row
          var cells = [];
          var children = trs[r].childNodes;
          for (var c = 0; c < children.length; c++) {
            if (children[c].localName === 'tc') {
              cells.push(getXmlElementText(children[c], ns));
            }
          }
          if (cells.length >= 2 && cells[0] && cells[1]) {
            if (isHeaderRow(cells[0], cells[1])) continue;
            if (cells.length >= 3) {
              words.push({ word: cells[0], phonetic: cells[1], definition: cells[2] });
            } else {
              words.push({ word: cells[0], phonetic: '', definition: cells[1] });
            }
          }
        }
      }

      // Fallback: extract paragraph text and parse as plain text
      if (words.length === 0) {
        var body = xmlDoc.getElementsByTagNameNS(ns, 'body')[0];
        if (body) {
          var paras = body.getElementsByTagNameNS(ns, 'p');
          var lines = [];
          for (var p = 0; p < paras.length; p++) {
            var txt = getXmlElementText(paras[p], ns);
            if (txt) lines.push(txt);
          }
          words = parseWords(lines.join('\n'));
        }
      }

      return words;
    });
  }

  function readFileAndLoad(file) {
    $('file-name').textContent = file.name;

    if (isDocxFile(file)) {
      var reader = new FileReader();
      reader.onload = function (ev) {
        parseDocxArrayBuffer(ev.target.result)
          .then(function (words) {
            if (words.length > 0) {
              parsedWords = words;
              // Show in textarea as preview
              $('word-input').value = words.map(function (w) {
                var line = w.word;
                if (w.phonetic) line += ' | ' + w.phonetic;
                if (w.definition) line += ' | ' + w.definition;
                return line;
              }).join('\n');
              updateParseInfo();
            } else {
              alert('未能从文档中识别到单词，请检查文件格式。');
            }
          })
          .catch(function (err) {
            alert('Word 文档解析失败：' + err.message);
          });
      };
      reader.readAsArrayBuffer(file);
    } else {
      var reader2 = new FileReader();
      reader2.onload = function (ev) {
        $('word-input').value = ev.target.result;
        handleWordInput();
      };
      reader2.readAsText(file);
    }
  }

  // ========== Event Binding ==========
  function bindEvents() {
    // Setup: file input
    $('file-input').addEventListener('change', function (e) {
      var file = e.target.files[0];
      if (!file) return;
      readFileAndLoad(file);
    });

    // Setup: drag & drop
    var uploadArea = $('upload-area');
    uploadArea.addEventListener('dragover', function (e) {
      e.preventDefault();
      uploadArea.classList.add('dragover');
    });
    uploadArea.addEventListener('dragleave', function () {
      uploadArea.classList.remove('dragover');
    });
    uploadArea.addEventListener('drop', function (e) {
      e.preventDefault();
      uploadArea.classList.remove('dragover');
      var file = e.dataTransfer.files[0];
      if (!file) return;
      readFileAndLoad(file);
    });

    // Setup: textarea input
    $('word-input').addEventListener('input', handleWordInput);

    // Setup: config changes
    $('portion-count').addEventListener('input', updatePortionPreview);

    // Setup: import
    $('btn-import').addEventListener('click', handleImport);

    // Dashboard: resume
    $('btn-resume').addEventListener('click', resumeSession);

    // Dashboard: reset
    $('btn-reset').addEventListener('click', handleReset);

    // Session: back
    $('btn-back').addEventListener('click', handleBack);

    // Session: next word
    $('btn-next').addEventListener('click', nextWord);

    // Session: mark word
    $('btn-mark').addEventListener('click', markWord);

    // Session: end group
    $('btn-end-group').addEventListener('click', function () {
      if (isLearnNewPhase()) {
        finalizeGroup();
      }
    });

    // Session: continue (phase transition)
    $('btn-continue').addEventListener('click', continueToNextPhase);

    // Session: reveal definition
    $('definition-mask').addEventListener('click', toggleDefinition);
    $('word-definition-area').addEventListener('click', function (e) {
      if (e.target === $('definition-mask') || $('definition-mask').contains(e.target)) {
        toggleDefinition();
      }
    });

    // Session: return to dashboard
    $('btn-to-dashboard').addEventListener('click', function () {
      showView('dashboard');
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', function (e) {
      if (!$('view-session').classList.contains('active')) return;
      if (!state.session) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

      if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowRight') {
        e.preventDefault();
        if (!$('step-transition').classList.contains('hidden')) {
          continueToNextPhase();
          return;
        }
        if (!$('session-complete').classList.contains('hidden')) {
          showView('dashboard');
          return;
        }
        if (!$('definition-mask').classList.contains('hidden')) {
          toggleDefinition();
          return;
        }
        nextWord();
      }

      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        if (!$('word-card').classList.contains('hidden') && isReviewPhase()) {
          markWord();
        }
      }

      if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        if (isLearnNewPhase() && !$('word-card').classList.contains('hidden')) {
          finalizeGroup();
        }
      }

      if (e.key === 'r' || e.key === 'R') {
        e.preventDefault();
        toggleDefinition();
      }

      if (e.key === 'Escape') {
        handleBack();
      }
    });
  }

  // ========== Initialization ==========
  function init() {
    bindEvents();

    if (state.words.length > 0 && state.portions.length > 0) {
      if (state.session) {
        showView('session');
      } else {
        showView('dashboard');
      }
    } else {
      showView('setup');
    }
  }

  init();
})();
