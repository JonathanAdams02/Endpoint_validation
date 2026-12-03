// ===== CONFIGURATION =====
const TEST_MODE        = 0;      // 1 = test mode, 0 = production
const PROTOCOL_VERSION = 3;      // 3 = MetaHuman walking videos (face x body), no MAIA-2.
                                 // Every doc written by this version has protocol_version: 3.
                                 // (2 = puppet videos with MAIA-2; older docs have no protocol_version field.)
const VIDEO_FOLDER = 'Videos_mp4/';   // relative to index.html
const EMOTIONS     = ['Happy', 'Sad', 'Angry'];

// ===== WHAT IS IN EACH VIDEO (read from the file name) =====
// File names as made by make_videos.py: LS_<body>_<movement>_nu-<emo>_<face>_L<level>_body.mp4
// e.g. LS_ian_walk_nu-sa_M12_L100_body.mp4 = body actor ian (Glasgow mocap), face actor M12 (ADFES),
// morph neutral -> sad, at 100% (the full emotion; L000 = the neutral end of that morph).
const EMO_CODE = { ha: 'happy', sa: 'sad', an: 'angry' };
function parseVideo(filename) {
    const base = filename.split('/').pop();
    const m = base.match(/^LS_([a-z]+)_([a-z]+)_nu-([a-z]{2})_([A-Z]\d+)_L(\d{3})(?:_([a-z]+))?\.mp4$/i);
    if (!m) return { parsed: false };
    const level = parseInt(m[5], 10);
    const morph = EMO_CODE[m[3].toLowerCase()] || m[3];
    return {
        parsed:           true,
        body_actor:       m[1],
        movement:         m[2],
        morph_emotion:    morph,                       // the emotion of the morph this clip belongs to
        level:            level,                       // 0 = neutral end, 100 = full emotion
        shown_emotion:    level === 0 ? 'neutral' : morph,   // what the clip shows
        face_actor:       m[4].toUpperCase(),
        sex:              m[4].toUpperCase().startsWith('F') ? 'female' : 'male',
        camera:           m[6] || null
    };
}

// Safety net for videos that stall or fail to load: the response buttons are revealed
// anyway after VIDEO_FALLBACK_MS, or after (video duration + VIDEO_END_MARGIN_MS) once
// the duration is known. Such trials are marked with video_end_reason = 'fallback' / 'error'.
const VIDEO_FALLBACK_MS   = 20000;
const VIDEO_END_MARGIN_MS = 3000;

// ===== FIREBASE CONFIG =====
const FIREBASE_CONFIG = {
    apiKey: "AIzaSyDr1Q-f5PG4bifxeSMmLlTghjB3jFos3uk",
    authDomain: "emosense-d75d4.firebaseapp.com",
    projectId: "emosense-d75d4",
    storageBucket: "emosense-d75d4.firebasestorage.app",
    messagingSenderId: "206150435854",
    appId: "1:206150435854:web:ecf8da5328a02483f2e85f"
};
// Two documents per participant, one in each collection (earlier data stays untouched in
// 'demographics', 'trials', 'maia2' and the *_v2 collections):
//  - demographics_v3: saved right after the demographics form
//  - trials_v3:       one doc with all video trials, saved at the end
// Both docs carry subject_id and session_id so they can be joined.
const COLLECTIONS = {
    demographics: 'demographics_v3',
    trials:       'trials_v3'
};

// ===== IDs =====
// subjectId is the short ID shown to participants. With only 9000 possible values,
// two participants can get the same one, so session_id is the unique key.
const subjectId = Math.floor(1000 + Math.random() * 9000);
const sessionId = (window.crypto && crypto.randomUUID)
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// Fields shared by every document, so the three docs can be joined and filtered.
const baseFields = {
    protocol_version: PROTOCOL_VERSION,
    session_id:       sessionId,
    subject_id:       subjectId,
    test_mode:        TEST_MODE === 1
};

// ===== TRIALS DOC (all video trials + session-level info; no demographics) =====
const session = {
    ...baseFields,
    sona_id:          null,   // filled in after the demographics form
    user_agent:       navigator.userAgent,
    screen:           { width: window.screen.width, height: window.screen.height },
    timing:           {},     // ISO timestamps of key moments
    durations_ms:     {},     // computed at the end
    trials:           [],
    self_report:      null,
    interactions:     null,   // blur / focus / fullscreen enter-exit events from jsPsych
    interaction_counts: null
};

// Kept so the download fallback can include everything if saving fails.
let demographicsDoc = null;
const pendingSaves  = [];     // promises resolving to true/false

function markTime(label) {
    session.timing[label] = new Date().toISOString();
}

function msBetween(startLabel, endLabel) {
    const a = session.timing[startLabel];
    const b = session.timing[endLabel];
    return (a && b) ? Date.parse(b) - Date.parse(a) : null;
}

// ===== AUTO ZOOM =====
function applyZoom() {
    const target = document.getElementById('jspsych-target');
    if (!target) return;
    const width = window.screen.width;
    if (width === 1920) {
        target.style.transform = '';
        target.style.transformOrigin = '';
        return;
    }
    const zoom = 0.01 * Math.floor(100 * width / 1920);
    target.style.transform       = `scale(${zoom})`;
    target.style.transformOrigin = 'top left';
}
window.addEventListener('load',   applyZoom);
window.addEventListener('resize', applyZoom);

// ===== PROGRESS BAR =====
function injectProgressBar() {
    if (document.getElementById('progress-bar-container')) return;
    const container = document.createElement('div');
    container.id = 'progress-bar-container';
    container.innerHTML = `<div id="progress-bar" style="width:0%"></div>`;
    document.body.appendChild(container);
    const label = document.createElement('div');
    label.id = 'progress-label';
    document.body.appendChild(label);
}

function updateProgress(current, total) {
    const bar   = document.getElementById('progress-bar');
    const label = document.getElementById('progress-label');
    if (bar)   bar.style.width = `${(current / total) * 100}%`;
    if (label) label.textContent = `${current} / ${total}`;
}

// ===== FIREBASE INIT =====
let db = null;

async function initFirebase() {
    try {
        const { initializeApp } = await import('https://www.gstatic.com/firebasejs/12.13.0/firebase-app.js');
        const { getFirestore, collection, addDoc, serverTimestamp }
            = await import('https://www.gstatic.com/firebasejs/12.13.0/firebase-firestore.js');
        const app = initializeApp(FIREBASE_CONFIG);
        db = getFirestore(app);
        db._collection      = collection;
        db._addDoc          = addDoc;
        db._serverTimestamp = serverTimestamp;
        console.log('Firebase initialised');
    } catch (e) {
        console.error('Firebase init failed:', e);
    }
}

// Writes one document. Retries a few times on failure.
// A local backup is kept in the browser in case every attempt fails.
async function saveDoc(collectionName, data) {
    // JSON round-trip removes undefined values, which Firestore rejects.
    const payload = JSON.parse(JSON.stringify(data));

    try { localStorage.setItem(`emosense_${collectionName}_${sessionId}`, JSON.stringify(payload)); } catch (e) {}

    if (!db) { console.error(`[save] ${collectionName}: Firebase not ready, cannot save`); return false; }

    console.log(`[save] ${collectionName}: saving…`, payload);

    for (let attempt = 1; attempt <= 3; attempt++) {
        try {
            // Firestore does not throw when it cannot reach the server; it just waits.
            // The timeout turns a silent hang into a visible error.
            const ref = await Promise.race([
                db._addDoc(db._collection(db, collectionName), {
                    ...payload,
                    saved_at: db._serverTimestamp()
                }),
                new Promise((_, reject) => setTimeout(
                    () => reject(new Error('timed out after 15 s (no answer from Firestore)')), 15000))
            ]);
            console.log(`[save] ${collectionName}: saved ✓ (doc id ${ref.id})`);
            return true;
        } catch (e) {
            console.error(`[save] ${collectionName}: attempt ${attempt} failed:`, e);
            await new Promise(r => setTimeout(r, 1000 * attempt));
        }
    }
    console.error(`[save] ${collectionName}: all attempts failed`);
    return false;
}

// ===== LOAD VIDEO LIST =====
let videoFiles = [];

fetch('video-list.json')
    .then(r => r.json())
    .then(data => {
        videoFiles = data;
        initFirebase().then(() => initializeExperiment());
    })
    .catch(err => {
        console.error('Error loading video list:', err);
        alert('Could not load video list. Make sure video-list.json exists.');
    });

// ===== MAIN EXPERIMENT =====
function initializeExperiment() {

    const jsPsych = initJsPsych({
        display_element: 'jspsych-target',
        on_finish: function() {
            updateProgress(videoFiles.length, videoFiles.length);
        }
    });

    const shuffledVideos = jsPsych.randomization.shuffle([...videoFiles]);
    const totalTrials    = shuffledVideos.length;
    session.n_trials     = totalTrials;

    injectProgressBar();

    // ===== WELCOME =====
    const welcome = {
        type: jsPsychHtmlButtonResponse,
        stimulus: `
            <div class="screen-center">
                <h1>Emotion Study</h1>
                <p>Thank you for participating in this study.</p>
                <p>
                    You will watch <strong>${totalTrials} short video clips</strong> of a virtual person walking
                    and answer one or two questions about each one.
                </p>
                <p>The whole session should take approximately 15–20 minutes.</p>
            </div>
        `,
        choices: ['Start'],
        button_html: `<div style="position:fixed; bottom:30px; left:50%; transform:translateX(-50%);"><button class="jspsych-btn" style="padding:12px 32px; font-size:16px; font-weight:bold; border-radius:8px; border:none; background:#007bff; color:#fff; box-shadow:0 4px 6px rgba(0,0,0,0.2); cursor:pointer;">Start</button></div>`,
        on_start: function() { markTime('experiment_start'); }
    };

    // ===== FULLSCREEN (enter) =====
    const enterFullscreen = {
        type: jsPsychFullscreen,
        fullscreen_mode: true,
        message: `
            <div style="max-width:700px; margin:0 auto; padding-top:60px;">
                <h2>Full-screen mode</h2>
                <p>This study runs in full-screen mode. Please stay in full screen until the end of the study.</p>
                <p>Click the button below to switch to full screen and continue.</p>
            </div>
        `,
        button_label: 'Enter full screen'
    };

    // ===== DEMOGRAPHICS =====
    const demographics = {
        type: jsPsychSurvey,
        pages: [
            [
                {
                    type: 'html',
                    prompt: '<h2 style="margin-bottom:4px;">About you</h2><p style="color:#666;margin-top:0;">Please answer a few questions before we begin.</p>'
                },
                {
                    type: 'drop-down',
                    name: 'age',
                    prompt: 'What is your age?',
                    options: Array.from({length: 83}, (_, i) => String(i + 18)),
                    required: true
                },
                {
                    type: 'drop-down',
                    name: 'gender',
                    prompt: 'What is your gender?',
                    options: ['Female', 'Male', 'Non-binary', 'Prefer not to say'],
                    required: true
                },
                {
                    type: 'drop-down',
                    name: 'native_language',
                    prompt: 'What is your native language?',
                    options: ['Dutch', 'English', 'French', 'German', 'Spanish', 'Other'],
                    required: true
                },
                {
                    type: 'drop-down',
                    name: 'education',
                    prompt: 'What is your highest completed level of education?',
                    options: [
                        'Primary school',
                        'Secondary school',
                        'Bachelor\'s degree',
                        'Master\'s degree',
                        'PhD or higher',
                        'Other'
                    ],
                    required: true
                },
                {
                    type: 'text',
                    name: 'sona_id',
                    prompt: 'What is your SONA ID?',
                    required: true
                }
            ]
        ],
        button_label_finish: 'Continue',
        data: { task: 'demographics', subject_id: subjectId },
        on_finish: function(data) {
            session.sona_id = data.response.sona_id;
            demographicsDoc = {
                ...baseFields,
                task:            'demographics',
                sona_id:         data.response.sona_id,
                age:             data.response.age,
                gender:          data.response.gender,
                native_language: data.response.native_language,
                education:       data.response.education
            };
            // Saved now (in the background), so it is also recorded for participants who drop out.
            pendingSaves.push(saveDoc(COLLECTIONS.demographics, demographicsDoc));
        }
    };

    // ===== INSTRUCTIONS =====
    const instructions = {
        type: jsPsychHtmlButtonResponse,
        stimulus: `
            <div class="screen-center">
                <h1>Instructions</h1>
                <p>
                    In this task you will watch short video clips of a virtual person walking.
                    <strong>Each video is shown only once.</strong>
                    Watch it carefully: when it ends, it disappears and you cannot replay it.
                </p>
                <p>
                    <strong>Step 1 — Do you detect an emotional expression?</strong><br>
                    After the video has ended, decide whether you detected an emotional expression
                    in the person, or whether they looked neutral.
                    Click <em>Emotional</em> or <em>Neutral</em>.
                </p>
                <p>
                    <strong>Step 2 — Which emotion?</strong><br>
                    If you detected an emotional expression, you will then be asked to identify
                    which of the following three emotions the person expressed:
                </p>
                <p style="font-size:17px; font-weight:bold; letter-spacing:0.03em;">
                    Happy &nbsp;&middot;&nbsp; Sad &nbsp;&middot;&nbsp; Angry
                </p>
                <p>
                    Choose the option that best matches what you saw, even if the expression was
                    subtle or ambiguous. If you chose <em>Neutral</em> in Step 1, no second
                    question will appear.
                </p>
                <p style="color:#555;">
                    Please answer as honestly as possible.
                </p>
            </div>
        `,
        choices: ['Begin'],
        button_html: `<div style="position:fixed; bottom:30px; left:50%; transform:translateX(-50%);"><button class="jspsych-btn" style="padding:12px 32px; font-size:16px; font-weight:bold; border-radius:8px; border:none; background:#007bff; color:#fff; box-shadow:0 4px 6px rgba(0,0,0,0.2); cursor:pointer;">Begin</button></div>`
    };

    // ===== PRELOAD =====
    const preload = {
        type: jsPsychPreload,
        video: shuffledVideos.map(f => `${VIDEO_FOLDER}${f}`),
        show_progress_bar: true,
        message: `
            <div class="screen-center">
                <h2>Loading videos...</h2>
                <p>Please wait while the videos are prepared. This may take a moment depending on your connection.</p>
            </div>
        `,
        error_message: '<p>Some videos could not be loaded. The experiment will continue anyway.</p>',
        continue_after_error: true,
        show_detailed_errors: TEST_MODE === 1
    };

    // ===== TIMELINE =====
    const timeline = [];
    timeline.push(welcome);
    timeline.push(enterFullscreen);
    timeline.push(demographics);
    timeline.push(preload);
    timeline.push(instructions);

    // ===== TRIALS =====
    shuffledVideos.forEach((filename, index) => {
        const trialNum = index + 1;

        // One record per video; stage 1 creates it, stage 2 (if shown) fills in the emotion.
        const info = parseVideo(filename);
        const record = {
            trial:              trialNum,
            video:              filename,
            ...info,                    // body_actor, face_actor, sex, morph_emotion, level, shown_emotion, ...
            stage1_response:    null,   // 'emotional' | 'neutral'
            stage1_rt_ms:       null,   // time from video end (buttons appearing) to click
            stage1_rt_total_ms: null,   // time from trial start (incl. video) to click
            video_shown_ms:     null,   // how long the video was on screen
            video_end_reason:   null,   // 'ended' | 'error' | 'fallback'
            stage2_emotion:     null,
            stage2_rt_ms:       null,
            stage1_correct:     null,   // emotional for L100, neutral for L000
            stage2_correct:     null    // chosen emotion = the morph's emotion (only when stage 2 shown)
        };

        // Per-trial state
        let trialStartTime = null;
        let revealTime     = null;
        let fallbackTimer  = null;

        // ----- STAGE 1: watch once, then Emotional or Neutral? -----
        const stage1 = {
            type: jsPsychHtmlButtonResponse,
            choices: ['Emotional', 'Neutral'],
            stimulus: function() {
                return `
                    ${TEST_MODE ? `<div style="position:fixed;top:60px;right:10px;background:red;color:#fff;padding:8px 14px;font-weight:bold;z-index:10000;border-radius:5px;">TEST MODE</div>` : ''}
                    <div class="trial-wrapper-stage1">
                        ${TEST_MODE ? `<div class="video-trial-label">${filename}</div>` : ''}
                        <div class="video-trial-label">Video ${trialNum} of ${totalTrials}</div>
                        <video id="stim-video-${trialNum}" src="${VIDEO_FOLDER}${filename}" autoplay muted playsinline
                            disablepictureinpicture controlslist="nodownload noplaybackrate"
                            style="max-height:85vh; max-width:95vw; width:100%; height:auto; display:block; margin:0 auto 40px auto;">
                        </video>
                        <div id="stage1-question-${trialNum}" class="response-question" style="display:none;">
                            Did the person express an emotion, or did they look neutral?
                        </div>
                    </div>
                    ${TEST_MODE ? `<button id="skip-btn-s1-${trialNum}" style="position:fixed;bottom:80px;right:20px;padding:10px 20px;font-size:14px;font-weight:bold;background:#ff9800;color:#fff;border:none;border-radius:6px;cursor:pointer;z-index:9999;">SKIP →</button>` : ''}
                `;
            },

            button_html: '<button class="jspsych-btn stage1-btn" style="padding:14px 40px; font-size:17px; font-weight:bold; border-radius:8px; border:none; background:#007bff; color:#fff; box-shadow:0 4px 6px rgba(0,0,0,0.2); cursor:pointer; margin:0 10px;">%choice%</button>',

            // Buttons appear directly under the question (see .response-screen in Styles.css)
            css_classes: ['response-screen'],

            data: {
                task:         'stage1',
                trial_number: trialNum,
                subject_id:   subjectId,
                video:        filename
            },

            on_start: function() {
                if (index === 0) markTime('video_task_start');
            },

            on_load: function() {
                updateProgress(index, totalTrials);
                trialStartTime = performance.now();
                revealTime     = null;

                const vid      = document.getElementById(`stim-video-${trialNum}`);
                const question = document.getElementById(`stage1-question-${trialNum}`);
                const btnGroup = document.getElementById('jspsych-html-button-response-btngroup');

                // Buttons are removed from the layout (and unclickable) while the video plays.
                // 'important' is needed because Styles.css sets display:flex !important.
                if (btnGroup) {
                    btnGroup.style.setProperty('display', 'none', 'important');
                }

                // Hide the video and show the question + buttons (runs only once per trial).
                const reveal = (reason) => {
                    if (revealTime !== null) return;
                    revealTime = performance.now();
                    clearTimeout(fallbackTimer);

                    record.video_end_reason = reason;
                    record.video_shown_ms   = Math.round(revealTime - trialStartTime);

                    if (vid) {
                        vid.pause();
                        vid.style.display = 'none';
                        vid.removeAttribute('src');
                        vid.load();
                    }
                    if (question) question.style.display = 'block';
                    if (btnGroup) {
                        btnGroup.style.removeProperty('display');
                    }
                };

                // Safety net in case the video never ends (stall, blocked autoplay, load failure).
                fallbackTimer = setTimeout(() => reveal('fallback'), VIDEO_FALLBACK_MS);

                if (vid) {
                    const setFallbackFromDuration = () => {
                        if (isFinite(vid.duration) && vid.duration > 0) {
                            clearTimeout(fallbackTimer);
                            fallbackTimer = setTimeout(() => reveal('fallback'),
                                vid.duration * 1000 + VIDEO_END_MARGIN_MS);
                        }
                    };
                    vid.addEventListener('ended', () => reveal('ended'));
                    vid.addEventListener('error', () => reveal('error'));
                    vid.addEventListener('loadedmetadata', setFallbackFromDuration);
                    if (vid.readyState >= 1) setFallbackFromDuration();
                }

                if (TEST_MODE) {
                    const skipBtn = document.getElementById(`skip-btn-s1-${trialNum}`);
                    if (skipBtn) {
                        skipBtn.addEventListener('click', () => {
                            clearTimeout(fallbackTimer);
                            jsPsych.finishTrial({ response: 0, skipped: true });
                        });
                    }
                }
            },

            on_finish: function(data) {
                const clickTime = performance.now();
                clearTimeout(fallbackTimer);

                const vid = document.getElementById(`stim-video-${trialNum}`);
                if (vid) { vid.pause(); vid.removeAttribute('src'); }

                // response: 0 = Emotional, 1 = Neutral
                record.stage1_response    = (data.response === 0) ? 'emotional'
                                          : (data.response === 1) ? 'neutral'
                                          : null;
                record.stage1_rt_ms       = (revealTime !== null) ? Math.round(clickTime - revealTime) : null;
                record.stage1_rt_total_ms = (typeof data.rt === 'number') ? Math.round(data.rt) : null;
                if (record.parsed && record.stage1_response) {
                    record.stage1_correct = (record.stage1_response === 'emotional') === (record.level > 0);
                }
                if (data.skipped) record.skipped = true;

                session.trials.push(record);
                data.stage1_response = record.stage1_response;
            }
        };

        // ----- STAGE 2: Which emotion? (only after 'Emotional') -----
        const stage2 = {
            timeline: [
                {
                    type: jsPsychHtmlButtonResponse,
                    choices: EMOTIONS,

                    stimulus: `
                        <div class="response-question">
                            Which emotion did the person express?
                        </div>
                    `,

                    // Buttons appear directly under the question (see .response-screen in Styles.css)
                    css_classes: ['response-screen'],

                    // One button per choice; data.response = index of the clicked button (0–2).
                    button_html: '<button class="jspsych-btn emotion-afc-btn" style="padding:14px 30px; font-size:16px; font-weight:bold; border-radius:8px; border:none; background:#007bff; color:#fff; box-shadow:0 4px 6px rgba(0,0,0,0.2); cursor:pointer; margin:6px;">%choice%</button>',

                    data: {
                        task:         'stage2',
                        trial_number: trialNum,
                        subject_id:   subjectId,
                        video:        filename
                    },

                    on_finish: function(data) {
                        record.stage2_emotion = EMOTIONS[data.response] ?? null;
                        record.stage2_rt_ms   = (typeof data.rt === 'number') ? Math.round(data.rt) : null;
                        if (record.parsed && record.stage2_emotion) {
                            record.stage2_correct = record.stage2_emotion.toLowerCase() === record.morph_emotion;
                        }
                    }
                }
            ],
            conditional_function: function() {
                return record.stage1_response === 'emotional';
            }
        };

        timeline.push(stage1);
        timeline.push(stage2);
    });

    // ===== END OF VIDEO TASK =====
    const transitionScreen = {
        type: jsPsychHtmlButtonResponse,
        stimulus: `
            <div class="screen-center">
                <h1>Well done!</h1>
                <p>You have finished rating all ${totalTrials} video clips.</p>
                <p>There is one last question. Click <strong>Continue</strong> when you are ready.</p>
            </div>
        `,
        choices: ['Continue'],
        button_html: `<div style="position:fixed; bottom:30px; left:50%; transform:translateX(-50%);"><button class="jspsych-btn" style="padding:12px 32px; font-size:16px; font-weight:bold; border-radius:8px; border:none; background:#007bff; color:#fff; box-shadow:0 4px 6px rgba(0,0,0,0.2); cursor:pointer;">Continue</button></div>`,
        on_start: function() { markTime('video_task_end'); }
    };

    // ===== SELF-REPORTED ATTENTION =====
    const selfReport = {
        type: jsPsychSurvey,
        pages: [
            [
                {
                    type: 'html',
                    prompt: '<h2 style="margin-bottom:4px;">One last question</h2>'
                },
                {
                    type: 'multi-choice',
                    name: 'attention',
                    prompt: 'Did you pay attention and answer carefully throughout this study? ' +
                            'Please be honest — your answer will not affect your SONA credit in any way.',
                    options: [
                        'Yes, I paid attention and answered carefully throughout',
                        'Mostly, but my attention lapsed at times',
                        'No, I did not pay attention — please do not use my data'
                    ],
                    required: true
                }
            ]
        ],
        button_label_finish: 'Continue',
        data: { task: 'self_report', subject_id: subjectId },
        on_finish: function(data) {
            session.self_report = { ...data.response };
        }
    };

    // ===== SAVE (single write to Firebase) =====
    let saveSucceeded = false;

    const savingScreen = {
        type: jsPsychHtmlButtonResponse,
        stimulus: `
            <div class="screen-center">
                <h2>Saving your responses…</h2>
                <p>Please do not close this window.</p>
            </div>
        `,
        choices: [],
        on_load: async function() {
            markTime('experiment_end');
            session.durations_ms = {
                total:      msBetween('experiment_start', 'experiment_end'),
                video_task: msBetween('video_task_start', 'video_task_end')
            };

            const interactions = jsPsych.data.getInteractionData().values();
            session.interactions = interactions;
            session.interaction_counts = {
                blur:            interactions.filter(e => e.event === 'blur').length,
                fullscreen_exit: interactions.filter(e => e.event === 'fullscreenexit').length
            };

            pendingSaves.push(saveDoc(COLLECTIONS.trials, session));
            const results = await Promise.all(pendingSaves);
            saveSucceeded = results.length === 2 && results.every(Boolean);
            jsPsych.finishTrial();
        }
    };

    // ===== FULLSCREEN (exit) =====
    const exitFullscreen = {
        type: jsPsychFullscreen,
        fullscreen_mode: false,
        delay_after: 0
    };

    // ===== END SCREEN =====
    const endScreen = {
        type: jsPsychHtmlButtonResponse,
        stimulus: function() {
            if (saveSucceeded) {
                return `
                    <div class="screen-center">
                        <h1>Thank you!</h1>
                        <p>You have completed the study. Your responses have been saved. You can now close this window.</p>
                        <p style="font-size:13px; color:#aaa;">Participant ID: ${subjectId}</p>
                    </div>
                `;
            }
            const backup = encodeURIComponent(JSON.stringify({
                demographics: demographicsDoc,
                trials:       session
            }));
            return `
                <div class="screen-center">
                    <h1>Thank you!</h1>
                    <p>You have completed the study, but your responses could not be saved automatically.</p>
                    <p>
                        Please <a href="data:application/json;charset=utf-8,${backup}"
                        download="emosense_${subjectId}.json">download your responses</a>
                        and send the file to the researcher, together with your participant ID.
                    </p>
                    <p style="font-size:13px; color:#aaa;">Participant ID: ${subjectId}</p>
                </div>
            `;
        },
        choices: []
    };

    timeline.push(transitionScreen);
    timeline.push(selfReport);
    timeline.push(savingScreen);
    timeline.push(exitFullscreen);
    timeline.push(endScreen);

    jsPsych.run(timeline);
}