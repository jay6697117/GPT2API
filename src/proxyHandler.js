import axios from 'axios';

const CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex';
const CODEX_CLIENT_VERSION = '0.125.0';
const CODEX_USER_AGENT = 'codex_cli_rs/0.125.0 (Mac OS 26.0.1; arm64) Apple_Terminal/464';
const DEFAULT_IMAGE_MODEL = 'gpt-5.5';
const DEFAULT_IMAGE_SIZE = '1024x1024';
const DEFAULT_IMAGE_MAX_RETRIES = 5;
const DEFAULT_IMAGE_INSTRUCTIONS = 'You are an image generation assistant. Use the image_generation tool to create the requested image and return the generated result. If image generation is rate-limited, do not rewrite, shorten, or simplify the user prompt. Retry the same request after the rate-limit delay.';

class ImageRateLimitError extends Error {
  constructor(message, retryAfterSeconds = null) {
    super(message);
    this.name = 'ImageRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
    this.statusCode = 429;
  }
}

class ImageStreamError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ImageStreamError';
    this.statusCode = 502;
  }
}

function createHttpError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * 代理处理器
 */
class ProxyHandler {
  constructor(tokenManager) {
    this.tokenManager = tokenManager;
  }

  /**
   * 生成会话 ID
   */
  generateSessionId() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
      const r = Math.random() * 16 | 0;
      const v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
  }

  /**
   * 转换 OpenAI 格式请求到 Codex 格式
   */
  transformRequest(openaiRequest) {
    const { model, messages, stream = true, stream_options, ...rest } = openaiRequest;

    // 提取 system 消息作为 instructions
    let instructions = '';
    const userMessages = [];
    
    for (const msg of messages) {
      if (msg.role === 'system') {
        // system 消息转为 instructions
        const content = Array.isArray(msg.content) 
          ? msg.content.map(c => c.text || c).join('\n')
          : msg.content;
        instructions += (instructions ? '\n' : '') + content;
      } else {
        // 其他消息保留
        userMessages.push(msg);
      }
    }

    // 转换消息格式
    const input = userMessages.map(msg => {
      const contentType = msg.role === 'assistant' ? 'output_text' : 'input_text';
      
      return {
        type: 'message',
        role: msg.role,
        content: Array.isArray(msg.content) 
          ? msg.content.map(c => {
              // 处理不同类型的内容
              if (c.type === 'text') {
                return { type: contentType, text: c.text || c };
              } else if (c.type === 'image_url') {
                // OpenAI 的 image_url 转换为 Codex 的 input_image
                return { 
                  type: 'input_image', 
                  image_url: c.image_url?.url || c.image_url 
                };
              } else {
                return c;
              }
            })
          : [{ type: contentType, text: msg.content }]
      };
    });

    // 移除 Codex 不支持的参数
    const codexRequest = {
      model: model || 'gpt-5.3-codex',
      input,
      instructions: instructions || '',
      stream,
      store: false  // 必须设置为 false
    };

    // 只保留 Codex 支持的参数
    if (rest.temperature !== undefined) codexRequest.temperature = rest.temperature;
    if (rest.max_tokens !== undefined) codexRequest.max_tokens = rest.max_tokens;
    if (rest.top_p !== undefined) codexRequest.top_p = rest.top_p;

    return codexRequest;
  }

  /**
   * 转换 Codex 响应到 OpenAI 格式
   */
  transformResponse(codexResponse, model, isStream = false, state = {}) {
    if (isStream) {
      // 流式响应处理
      const line = codexResponse.toString().trim();
      
      if (!line.startsWith('data:')) {
        return null;
      }

      const data = line.slice(5).trim();
      
      if (data === '[DONE]') {
        return 'data: [DONE]\n\n';
      }

      try {
        const parsed = JSON.parse(data);
        
        // 保存响应 ID 和创建时间
        if (parsed.type === 'response.created') {
          state.responseId = parsed.response?.id;
          state.createdAt = parsed.response?.created_at || Math.floor(Date.now() / 1000);
          state.model = parsed.response?.model || model;
          return null;
        }

        const responseId = state.responseId || 'chatcmpl-' + Date.now();
        const createdAt = state.createdAt || Math.floor(Date.now() / 1000);
        const modelName = state.model || model;
        
        // 处理不同类型的事件 - 根据原项目的实现
        if (parsed.type === 'response.output_text.delta') {
          // 文本增量更新
          return `data: ${JSON.stringify({
            id: responseId,
            object: 'chat.completion.chunk',
            created: createdAt,
            model: modelName,
            choices: [{
              index: 0,
              delta: { role: 'assistant', content: parsed.delta || '' },
              finish_reason: null
            }]
          })}\n\n`;
        } else if (parsed.type === 'response.reasoning_summary_text.delta') {
          // 推理内容增量
          return `data: ${JSON.stringify({
            id: responseId,
            object: 'chat.completion.chunk',
            created: createdAt,
            model: modelName,
            choices: [{
              index: 0,
              delta: { role: 'assistant', reasoning_content: parsed.delta || '' },
              finish_reason: null
            }]
          })}\n\n`;
        } else if (parsed.type === 'response.completed') {
          // 提取使用信息
          const usage = parsed.response?.usage || {};
          return `data: ${JSON.stringify({
            id: parsed.response_id || 'chatcmpl-' + Date.now(),
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: model,
            choices: [{
              index: 0,
              delta: {},
              finish_reason: 'stop'
            }],
            usage: {
              prompt_tokens: usage.input_tokens || 0,
              completion_tokens: usage.output_tokens || 0,
              total_tokens: usage.total_tokens || 0
            }
          })}\n\n`;
        }
      } catch (e) {
        // 忽略 JSON 解析错误，可能是不完整的数据
        return null;
      }

      return null;
    } else {
      // 非流式响应处理
      try {
        const parsed = typeof codexResponse === 'string' 
          ? JSON.parse(codexResponse) 
          : codexResponse;

        const response = parsed.response || {};
        const output = response.output || [];
        
        // 提取消息内容
        let content = '';
        for (const item of output) {
          if (item.type === 'message' && item.content) {
            for (const part of item.content) {
              if (part.type === 'output_text') {
                content += part.text || '';
              }
            }
          }
        }

        const usage = response.usage || {};

        return {
          id: response.id || 'chatcmpl-' + Date.now(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: content
            },
            finish_reason: 'stop'
          }],
          usage: {
            prompt_tokens: usage.input_tokens || 0,
            completion_tokens: usage.output_tokens || 0,
            total_tokens: usage.total_tokens || 0
          }
        };
      } catch (e) {
        throw new Error(`转换响应失败: ${e.message}`);
      }
    }
  }

  buildImagePayload(openaiRequest) {
    const prompt = openaiRequest.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw createHttpError('prompt is required', 400);
    }

    const model = openaiRequest.model || DEFAULT_IMAGE_MODEL;
    const size = openaiRequest.size || DEFAULT_IMAGE_SIZE;
    if (typeof size !== 'string' || !/^\d+x\d+$/.test(size)) {
      throw createHttpError('size must be like 1024x1024', 400);
    }

    const responseFormat = openaiRequest.response_format || 'b64_json';
    if (!['b64_json', 'url'].includes(responseFormat)) {
      throw createHttpError('response_format must be b64_json or url', 400);
    }

    const imageInputs = this.normalizeImageInputs(openaiRequest);
    const action = openaiRequest.action || (imageInputs.length > 0 ? 'edit' : 'generate');
    if (!['auto', 'generate', 'edit'].includes(action)) {
      throw createHttpError('action must be auto, generate, or edit', 400);
    }

    const content = [{ type: 'input_text', text: prompt }];
    for (const imageUrl of imageInputs) {
      content.push({ type: 'input_image', image_url: imageUrl });
    }
    if (openaiRequest.mask) {
      content.push({ type: 'input_image_mask', image_url: this.normalizeImageValue(openaiRequest.mask) });
    }

    return {
      model,
      prompt,
      responseFormat,
      body: {
        model,
        instructions: DEFAULT_IMAGE_INSTRUCTIONS,
        input: [{ role: 'user', content }],
        store: false,
        stream: true,
        tools: [{ type: 'image_generation', size, action }]
      }
    };
  }

  normalizeImageInputs(openaiRequest) {
    const values = [];
    const add = (value) => {
      if (value === undefined || value === null) return;
      if (Array.isArray(value)) {
        for (const item of value) add(item);
        return;
      }
      values.push(this.normalizeImageValue(value));
    };

    add(openaiRequest.image);
    add(openaiRequest.images);
    add(openaiRequest.image_url);
    add(openaiRequest.image_urls);

    return values;
  }

  normalizeImageValue(value) {
    if (typeof value === 'string') {
      return value;
    }
    if (typeof value === 'object') {
      const nested = value.url || value.image_url?.url || value.image_url;
      if (typeof nested === 'string') {
        return nested;
      }
    }
    throw createHttpError('image inputs must be strings, data URLs, or image_url objects', 400);
  }

  parseRetryAfterSeconds(message) {
    const match = /try again in\s+(\d+(?:\.\d+)?)\s*(ms|s)/i.exec(message);
    if (!match) {
      return null;
    }

    const value = Number(match[1]);
    return match[2].toLowerCase() === 'ms' ? value / 1000 : value;
  }

  isImageRateLimitError(error) {
    return error?.code === 'rate_limit_exceeded' && [
      'input-images',
      'image_generation',
      'rate_limit_error'
    ].includes(error?.type);
  }

  getStreamError(event) {
    if (event?.error && typeof event.error === 'object') {
      return event.error;
    }
    if (event?.type === 'error') {
      return { message: JSON.stringify(event) };
    }
    return null;
  }

  processImageStreamLine(line, outputItems) {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) {
      return;
    }

    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') {
      return;
    }

    const event = JSON.parse(payload);
    const error = this.getStreamError(event);
    if (error) {
      const message = String(error.message || JSON.stringify(error));
      if (this.isImageRateLimitError(error)) {
        throw new ImageRateLimitError(message, this.parseRetryAfterSeconds(message));
      }
      throw new ImageStreamError(message);
    }

    if (event.type === 'response.output_item.done' && event.item) {
      outputItems.push(event.item);
    }
    if (event.type === 'response.completed' && Array.isArray(event.response?.output)) {
      outputItems.push(...event.response.output);
    }
  }

  async readStreamAsText(stream) {
    return await new Promise((resolve, reject) => {
      let data = '';
      stream.on('data', chunk => {
        data += chunk.toString();
      });
      stream.on('end', () => resolve(data));
      stream.on('error', reject);
    });
  }

  async normalizeAxiosImageError(error) {
    const statusCode = error.response?.status || 500;
    let message = error.message;

    if (error.response?.data) {
      if (typeof error.response.data === 'string') {
        message = error.response.data;
      } else if (error.response.data.on) {
        message = await this.readStreamAsText(error.response.data);
      } else {
        message = JSON.stringify(error.response.data);
      }
    }

    try {
      const parsed = JSON.parse(message);
      const parsedError = parsed.error;
      if (this.isImageRateLimitError(parsedError)) {
        const retryMessage = String(parsedError.message || message);
        return new ImageRateLimitError(retryMessage, this.parseRetryAfterSeconds(retryMessage));
      }
      if (parsedError?.message) {
        message = parsedError.message;
      }
    } catch (e) {
      // 保留原始错误文本
    }

    return createHttpError(message, statusCode);
  }

  async requestImageOnce(codexRequest, accessToken) {
    let response;
    try {
      response = await axios.post(
        `${CODEX_BASE_URL}/responses`,
        codexRequest,
        {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': CODEX_USER_AGENT,
            'Version': CODEX_CLIENT_VERSION,
            'Openai-Beta': 'responses=experimental',
            'Session_id': this.generateSessionId(),
            'Accept': 'text/event-stream'
          },
          responseType: 'stream',
          timeout: 600000
        }
      );
    } catch (error) {
      throw await this.normalizeAxiosImageError(error);
    }

    return await new Promise((resolve, reject) => {
      const outputItems = [];
      let buffer = '';

      const processLine = (line) => {
        try {
          this.processImageStreamLine(line, outputItems);
        } catch (error) {
          reject(error);
        }
      };

      response.data.on('data', chunk => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          processLine(line);
        }
      });

      response.data.on('end', () => {
        if (buffer.trim()) {
          processLine(buffer);
        }
        resolve(outputItems);
      });

      response.data.on('error', reject);
    });
  }

  extractImageBase64(outputItems) {
    for (const item of outputItems) {
      if (item?.type === 'image_generation_call' && item.result) {
        return item.result;
      }
    }
    throw createHttpError('No image_generation_call result returned', 502);
  }

  retryDelaySeconds(error, attempt) {
    if (error.retryAfterSeconds !== null && error.retryAfterSeconds !== undefined) {
      return Math.max(error.retryAfterSeconds, 0.25);
    }
    return Math.min(2 ** (attempt - 1), 8);
  }

  async generateImage(openaiRequest) {
    const n = openaiRequest.n === undefined ? 1 : Number(openaiRequest.n);
    if (!Number.isInteger(n) || n < 1 || n > 4) {
      throw createHttpError('n must be an integer from 1 to 4', 400);
    }

    const maxRetries = openaiRequest.max_retries === undefined
      ? DEFAULT_IMAGE_MAX_RETRIES
      : Number(openaiRequest.max_retries);
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10) {
      throw createHttpError('max_retries must be an integer from 0 to 10', 400);
    }

    const { body, prompt, responseFormat } = this.buildImagePayload(openaiRequest);
    const accessToken = await this.tokenManager.getValidToken();
    const data = [];

    for (let imageIndex = 0; imageIndex < n; imageIndex++) {
      let imageBase64 = null;
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        try {
          const outputItems = await this.requestImageOnce(body, accessToken);
          imageBase64 = this.extractImageBase64(outputItems);
          break;
        } catch (error) {
          if (!(error instanceof ImageRateLimitError) || attempt > maxRetries) {
            throw error;
          }
          await sleep(this.retryDelaySeconds(error, attempt) * 1000);
        }
      }

      data.push(responseFormat === 'url'
        ? { url: `data:image/png;base64,${imageBase64}`, revised_prompt: prompt }
        : { b64_json: imageBase64, revised_prompt: prompt });
    }

    return {
      created: Math.floor(Date.now() / 1000),
      data
    };
  }

  /**
   * 处理流式请求
   */
  async handleStreamRequest(req, res) {
    try {
      const openaiRequest = req.body;
      // console.log('收到请求:', JSON.stringify(openaiRequest, null, 2));
      
      const codexRequest = this.transformRequest(openaiRequest);
      // console.log('转换后的 Codex 请求:', JSON.stringify(codexRequest, null, 2));
      
      const accessToken = await this.tokenManager.getValidToken();

      // 设置响应头
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');

      const response = await axios.post(
        `${CODEX_BASE_URL}/responses`,
        codexRequest,
        {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': CODEX_USER_AGENT,
            'Version': CODEX_CLIENT_VERSION,
            'Openai-Beta': 'responses=experimental',
            'Session_id': this.generateSessionId(),
            'Accept': 'text/event-stream'
          },
          responseType: 'stream',
          timeout: 300000 // 5 分钟超时
        }
      );

      // 处理流式响应
      let buffer = '';
      const state = {}; // 用于保存响应 ID 和创建时间
      
      response.data.on('data', (chunk) => {
        buffer += chunk.toString();
        const lines = buffer.split('\n');
        
        // 保留最后一行（可能不完整）
        buffer = lines.pop() || '';
        
        for (const line of lines) {
          if (line.trim()) {
            const transformed = this.transformResponse(line, openaiRequest.model, true, state);
            if (transformed) {
              res.write(transformed);
            }
          }
        }
      });

      response.data.on('end', () => {
        // 处理缓冲区中剩余的数据
        if (buffer.trim()) {
          const transformed = this.transformResponse(buffer, openaiRequest.model, true, state);
          if (transformed) {
            res.write(transformed);
          }
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });

      response.data.on('error', (error) => {
        console.error('流式响应错误:', error.message);
        res.end();
      });

    } catch (error) {
      console.error('代理请求失败:', error.message);
      if (error.response) {
        console.error('响应状态:', error.response.status);
        console.error('响应头:', error.response.headers);
        
        // 尝试读取响应数据
        if (error.response.data) {
          if (typeof error.response.data === 'string') {
            console.error('响应数据:', error.response.data);
          } else if (error.response.data.on) {
            // 如果是流，尝试读取
            let data = '';
            error.response.data.on('data', chunk => {
              data += chunk.toString();
            });
            error.response.data.on('end', () => {
              console.error('响应数据:', data);
            });
          } else {
            try {
              console.error('响应数据:', JSON.stringify(error.response.data));
            } catch (e) {
              console.error('响应数据类型:', typeof error.response.data);
            }
          }
        }
      }
      
      if (!res.headersSent) {
        res.status(error.response?.status || 500).json({
          error: {
            message: error.response?.data?.error?.message || error.message,
            type: 'proxy_error',
            code: error.response?.status || 500
          }
        });
      }
    }
  }

  /**
   * 处理非流式请求
   */
  async handleNonStreamRequest(req, res) {
    try {
      const openaiRequest = req.body;
      // console.log('收到请求:', JSON.stringify(openaiRequest, null, 2));
      
      const codexRequest = this.transformRequest({ ...openaiRequest, stream: false });
      // console.log('转换后的 Codex 请求:', JSON.stringify(codexRequest, null, 2));
      
      const accessToken = await this.tokenManager.getValidToken();

      const response = await axios.post(
        `${CODEX_BASE_URL}/responses`,
        codexRequest,
        {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'User-Agent': CODEX_USER_AGENT,
            'Version': CODEX_CLIENT_VERSION,
            'Openai-Beta': 'responses=experimental',
            'Session_id': this.generateSessionId()
          },
          timeout: 300000
        }
      );

      // 处理响应数据 - 查找 response.completed 事件
      let finalResponse = null;
      const lines = response.data.split('\n');
      
      for (const line of lines) {
        if (line.trim().startsWith('data:')) {
          const data = line.slice(5).trim();
          try {
            const parsed = JSON.parse(data);
            if (parsed.type === 'response.completed') {
              finalResponse = parsed;
              break;
            }
          } catch (e) {
            // 忽略解析错误
          }
        }
      }

      if (!finalResponse) {
        throw new Error('未收到完整响应');
      }

      // 转换为 OpenAI 格式
      const transformed = this.transformNonStreamResponse(finalResponse, openaiRequest.model);
      res.json(transformed);

    } catch (error) {
      console.error('代理请求失败:', error.message);
      if (error.response) {
        console.error('响应状态:', error.response.status);
        console.error('响应头:', error.response.headers);
        try {
          console.error('响应数据:', typeof error.response.data === 'string' 
            ? error.response.data 
            : JSON.stringify(error.response.data));
        } catch (e) {
          console.error('响应数据无法序列化');
        }
      }
      
      res.status(error.response?.status || 500).json({
        error: {
          message: error.response?.data?.error?.message || error.message,
          type: 'proxy_error',
          code: error.response?.status || 500
        }
      });
    }
  }
}

export default ProxyHandler;
