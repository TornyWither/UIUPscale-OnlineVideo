import vertSrc from './shaders/fullscreen.vert.glsl';
import commonSrc from './shaders/common.glsl';
import easuSrc from './shaders/easu.frag.glsl';
import bicubicSrc from './shaders/bicubic.frag.glsl';
import bilinearSrc from './shaders/bilinear.frag.glsl';
import rcasSrc from './shaders/rcas.frag.glsl';
import anime4kOutSrc from './shaders/anime4k-out.frag.glsl';
import { ANIME4K_MODE_B, NEURAL_PLUS, NEURAL_RESTORE } from './anime4k.ts';
import { HookPipeline } from './hook-pipeline.ts';

const FRAG_HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

const MODE_PROGRAM = {
  fsr: 'easu',
  bicubic: 'bicubic',
  bilinear: 'bilinear',
};

const UNIFORMS = ['u_outSize', 'u_flipY', 'u_inSize', 'u_sharpness', 'u_denoise', 'u_clamp', 'u_bicubic'];

const STATS_UNIT = 2;

/** Anime4K pipelines per neural mode. */
const NEURAL_SOURCES = {
  anime: ANIME4K_MODE_B,
  neural: NEURAL_RESTORE,
  'neural-plus': NEURAL_PLUS,
};

/**
 * A small WebGL2 renderer: upload the current video frame to a texture,
 * upscale it (EASU, bicubic or bilinear), then optionally sharpen it with
 * RCAS at the output resolution.
 *
 * Only one context, one source texture and one output-sized intermediate
 * texture are used. The intermediate texture exists only while sharpening is
 * enabled.
 */
export class Upscaler {
  /**
   * @param {HTMLCanvasElement} canvas
   */
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'low-power',
    });
    if (!gl) throw new Error('WebGL2 not available');

    this.gl = gl;
    this.canvas = canvas;
    this.textureLimit = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    this.maxSize = Math.min(this.textureLimit, 8192);
    this.disposed = false;
    this.mid = null;
    /** Compiled HookPipeline per neural mode. */
    this.pipelines = new Map();
    /** HookPipeline whose programs are still compiling. */
    this.pending = null;
    this.floatTargets = false;
    this.srcW = 0;
    this.srcH = 0;

    this.onContextLost = (event) => {
      // Allow the browser to restore the context.
      event.preventDefault();
    };
    this.onContextRestored = () => {
      try {
        this.init();
      } catch {
        // If restoring fails, render() will simply keep skipping while the
        // context is unusable; the session disposes it when it is removed.
      }
    };
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    this.init();
  }

  get contextLost() {
    return this.gl.isContextLost();
  }

  /**
   * Upload the current frame of `source` and draw it on the canvas.
   *
   * @param {TexImageSource} source
   * @param {number} srcW
   * @param {number} srcH
   * @param {{mode:'fsr'|'bicubic'|'bilinear'|'anime'|'neural'|'neural-plus', sharpness:number, denoise?:boolean}} options
   */
  render(source, srcW, srcH, options) {
    const gl = this.gl;
    if (this.disposed || gl.isContextLost() || !srcW || !srcH) return;

    const outW = gl.drawingBufferWidth;
    const outH = gl.drawingBufferHeight;
    if (!outW || !outH) return;

    this.upload(source, srcW, srcH);
    gl.bindVertexArray(this.vao);

    // The neural pipeline compiles in the background, one program per second.
    // A frame drawn with FSR in the meantime must still start that compilation.
    const pipeline = this.warmUp(options.mode);
    if (pipeline) {
      // Same order as the spatial path: allocate the intermediate target
      // first, then draw into it, then sharpen onto the canvas.
      if (Math.max(0, Math.min(1, options.sharpness / 100)) > 0) this.ensureMid(outW, outH);
      else this.releaseMid();
      this.renderNeural(pipeline, options);
      return;
    }
    // Neural textures of the other modes are not needed right now.
    for (const [mode, pipeline] of this.pipelines) {
      if (mode !== options.mode) pipeline.release();
    }

    const requested = NEURAL_SOURCES[options.mode] ? 'fsr' : options.mode;
    const upscale = this.programs[MODE_PROGRAM[requested] ?? 'easu'];
    const sharpen = Math.max(0, Math.min(1, options.sharpness / 100));

    if (sharpen > 0) {
      this.ensureMid(outW, outH);
      this.pass(upscale, this.srcTex, this.mid, options, this.srcW, this.srcH, false);
      this.pass(this.programs.rcas, this.mid.tex, null, options, this.srcW, this.srcH, true);
    } else {
      this.releaseMid();
      this.pass(upscale, this.srcTex, null, options, this.srcW, this.srcH, true);
    }
  }

  /** Force the GPU to finish the submitted work (used to measure frame cost). */
  finish() {
    if (!this.disposed && !this.gl.isContextLost()) this.gl.finish();
  }

  /** The neural pipelines need EXT_color_buffer_float for their half-float feature maps. */
  get supportsAnime4k() {
    return this.floatTargets;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    try {
      this.gl.getExtension('WEBGL_lose_context')?.loseContext();
    } catch {
      // The context may already be gone.
    }
  }

  init() {
    const gl = this.gl;
    this.programs = {
      easu: this.link(easuSrc),
      bicubic: this.link(bicubicSrc),
      bilinear: this.link(bilinearSrc),
      rcas: this.link(rcasSrc),
      anime4k: this.link(anime4kOutSrc),
    };
    this.vao = gl.createVertexArray();
    if (!this.vao) throw new Error('WebGL2 vertex array is unavailable');

    this.srcTex = this.createTexture(gl.LINEAR);
    this.mid = null;
    // The old context's objects are gone: every pipeline must be recreated.
    this.pipelines = new Map();
    this.pending = null;
    this.floatTargets = gl.getExtension('EXT_color_buffer_float') !== null;
    this.srcW = 0;
    this.srcH = 0;
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
  }

  /**
   * @param {TexImageSource} source
   * @param {number} w
   * @param {number} h
   */
  upload(source, w, h) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    if (w !== this.srcW || h !== this.srcH) {
      // Explicit storage, because texImage2D from a video with no frame yet
      // would leave the texture empty until the dimensions changed.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      this.srcW = w;
      this.srcH = h;
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, source);
  }

  ensureMid(w, h) {
    const gl = this.gl;
    if (this.mid && this.mid.w === w && this.mid.h === h) return;
    this.releaseMid();

    const tex = this.createTexture(gl.NEAREST);
    const fbo = gl.createFramebuffer();
    if (!fbo) throw new Error('WebGL2 framebuffer is unavailable');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.mid = { tex, fbo, w, h };
  }

  releaseMid() {
    if (!this.mid) return;
    const gl = this.gl;
    gl.deleteFramebuffer(this.mid.fbo);
    gl.deleteTexture(this.mid.tex);
    this.mid = null;
  }

  /**
   * Draw one pass into `target`, or onto the canvas when target is null.
   *
   * @param {{program: WebGLProgram, loc: Record<string, WebGLUniformLocation|null>}} entry
   * @param {WebGLTexture} input
   * @param {{tex:WebGLTexture,fbo:WebGLFramebuffer,w:number,h:number}|null} target
   * @param {{mode:string, sharpness:number, denoise?:boolean}} options
   * @param {number} srcW
   * @param {number} srcH
   * @param {boolean} flipY
   */
  pass(entry, input, target, options, srcW, srcH, flipY, clamp = 0, bicubic = 0) {
    const gl = this.gl;
    const w = target ? target.w : gl.drawingBufferWidth;
    const h = target ? target.h : gl.drawingBufferHeight;

    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, input);
    gl.useProgram(entry.program);
    gl.uniform2f(entry.loc.u_outSize, w, h);
    gl.uniform1i(entry.loc.u_flipY, flipY ? 1 : 0);
    gl.uniform2f(entry.loc.u_inSize, srcW, srcH);
    gl.uniform1f(entry.loc.u_sharpness, Math.max(0, Math.min(1, options.sharpness / 100)));
    gl.uniform1i(entry.loc.u_denoise, options.denoise === false ? 0 : 1);
    gl.uniform1i(entry.loc.u_clamp, clamp ? 1 : 0);
    gl.uniform1i(entry.loc.u_bicubic, bicubic ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * The compiled pipeline for `mode`, or null while it is still being
   * compiled. Compilation happens one program at a time (see
   * stepCompile()) so the page never freezes; FSR is drawn meanwhile.
   */
  warmUp(mode) {
    if (!NEURAL_SOURCES[mode] || !this.floatTargets) return null;
    if (this.pipelines.has(mode)) return this.pipelines.get(mode);
    if (!this.pending) {
      this.pending = { mode, pipeline: new HookPipeline(this.gl, NEURAL_SOURCES[mode]) };
    }
    while (this.pending) {
      const current = this.pending;
      if (current.pipeline.compileNext()) {
        this.pipelines.set(current.mode, current.pipeline);
        this.pending = null;
      }
      if (current.mode === mode) break;
    }
    return this.pipelines.get(mode) ?? null;
  }

  /** Compile the next pending program; keeps runs of a fraction of a millisecond. */
  stepCompile() {
    if (!this.pending) return true;
    const current = this.pending;
    if (current.pipeline.compileNext()) {
      this.pipelines.set(current.mode, current.pipeline);
      this.pending = null;
    }
    return this.pending === null;
  }

  /** True while at least one neural pipeline still has programs to compile. */
  get compiling() {
    return this.pending !== null;
  }

  /**
   * Run a neural pipeline and scale its result to the canvas.
   * The raw source is uploaded to unit 0; the pipeline uses units from 1.
   */
  renderNeural(anime, options) {
    const gl = this.gl;
    const { main, saved } = anime.run(
      { tex: this.srcTex, w: this.srcW, h: this.srcH },
      gl.drawingBufferWidth,
      gl.drawingBufferHeight,
    );
    const stats = saved.get('STATSMAX');
    gl.activeTexture(gl.TEXTURE0 + STATS_UNIT);
    gl.bindTexture(gl.TEXTURE_2D, stats ? stats.tex : null);

    const outW = gl.drawingBufferWidth;
    const outH = gl.drawingBufferHeight;
    // The CNN runs at ×2 of the source: when the canvas is smaller, the result
    // is minified, and bilinear minification would throw detail away.
    const minifying = main.w > outW * 1.05 || main.h > outH * 1.05;
    const bicubic = minifying ? 1 : 0;
    const sharpen = Math.max(0, Math.min(1, options.sharpness / 100));

    if (sharpen > 0 && this.mid) {
      // RCAS at the output resolution, like the spatial modes: it is what makes
      // the image look crisp instead of soft.
      this.pass(
        this.programs.anime4k,
        main.tex,
        this.mid,
        options,
        this.srcW,
        this.srcH,
        false,
        stats ? 1 : 0,
        bicubic,
      );
      this.pass(this.programs.rcas, this.mid.tex, null, options, this.srcW, this.srcH, true);
      return;
    }
    this.releaseMid();
    this.pass(
      this.programs.anime4k,
      main.tex,
      null,
      options,
      this.srcW,
      this.srcH,
      true,
      stats ? 1 : 0,
      bicubic,
    );
  }

  /** @param {number} filter */
  createTexture(filter) {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error('WebGL2 texture is unavailable');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  /** @param {string} fragBody */
  link(fragBody) {
    const gl = this.gl;
    const program = gl.createProgram();
    if (!program) throw new Error('WebGL2 program is unavailable');
    gl.attachShader(program, this.compile(gl.VERTEX_SHADER, vertSrc));
    gl.attachShader(program, this.compile(gl.FRAGMENT_SHADER, FRAG_HEADER + commonSrc + fragBody));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Shader link failed: ${gl.getProgramInfoLog(program)}`);
    }
    const loc = {};
    for (const name of UNIFORMS) loc[name] = gl.getUniformLocation(program, name);
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, 'u_in'), 0);
    gl.uniform1i(gl.getUniformLocation(program, 'u_stats'), STATS_UNIT);
    return { program, loc };
  }

  /**
   * @param {number} type
   * @param {string} src
   */
  compile(type, src) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) throw new Error('WebGL2 shader is unavailable');
    gl.shaderSource(shader, src);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(`Shader compilation failed: ${gl.getShaderInfoLog(shader)}`);
    }
    return shader;
  }
}
