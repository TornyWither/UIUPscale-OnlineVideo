/**
 * Rendering modes. `fsr` is AMD FidelityFX Super Resolution 1.0 (EASU + RCAS);
 * the two fallbacks are progressively cheaper. Every mode with sharpening > 0
 * ends with RCAS at the output resolution.
 */

/**
 * Neural quality presets. All of them run Anime4K's tiny CNNs on the GPU;
 * `fsr` and `bicubic` are the classic spatial upscalers.
 */
export const QUALITY_MODES = ['fsr', 'bicubic', 'anime', 'neural', 'neural-plus'];

/** Automatic fallback ladders, from the preferred mode to the cheapest. */
export const MODE_LADDERS = {
  fsr: ['fsr', 'bicubic', 'bilinear'],
  bicubic: ['bicubic', 'bilinear'],
  anime: ['anime', 'fsr', 'bicubic', 'bilinear'],
  neural: ['neural', 'fsr', 'bicubic', 'bilinear'],
  'neural-plus': ['neural-plus', 'neural', 'fsr', 'bicubic', 'bilinear'],
};

/** Short names used in the status box. */
export const MODE_LABELS = {
  fsr: 'FSR 1.0',
  bicubic: 'бикубик',
  bilinear: 'билинейный',
  anime: 'Anime4K',
  neural: 'нейро (универсальный)',
  'neural-plus': 'нейро+',
};

/** Modes rendered by an Anime4K pipeline. */
export const NEURAL_MODES = ['anime', 'neural', 'neural-plus'];

/** One-line explanation shown under the quality selector. */
export const MODE_NOTES = {
  fsr: 'Самый лёгкий режим: FSR 1.0, без нейросетей.',
  bicubic: 'Ещё экономнее: бикубик + резкость.',
  anime: 'Anime4K: лёгкий CNN для аниме; тяжелее FSR.',
  neural:
    'Нейро — мягкое восстановление сжатия без «мультяшного» upscale-CNN: аккуратнее на живом видео.',
  'neural-plus':
    'Нейро+ — восстановление + CNN-upscale ×2: резче на сжатом видео и аниме, но заметно тяжелее.',
};

export const DEFAULT_SHARPNESS = 85;
