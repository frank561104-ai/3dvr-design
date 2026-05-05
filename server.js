require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const fetch = require('node-fetch');
const { v4: uuidv4 } = require('uuid');
const multer = require('multer');

const app = express();
const PORT = process.env.PORT || 3000;

// ---------------------------------------------------------------------------
// 自动检测本机局域网 IP，用于生成手机可访问的二维码
// ---------------------------------------------------------------------------
function getLocalIP() {
    const os = require('os');
    const interfaces = os.networkInterfaces();
    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                return iface.address;
            }
        }
    }
    return 'localhost';
}

const LOCAL_IP = getLocalIP();
const BASE_URL = process.env.PUBLIC_BASE_URL || `http://${LOCAL_IP}:${PORT}`;

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ---------------------------------------------------------------------------
// Supabase client
// ---------------------------------------------------------------------------
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY
);

// ---------------------------------------------------------------------------
// OpenAI client（仅在配置了有效 Key 时初始化）
// ---------------------------------------------------------------------------
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const hasOpenAI = OPENAI_API_KEY && OPENAI_API_KEY !== '你的openai key';
const openai = hasOpenAI ? new OpenAI({ apiKey: OPENAI_API_KEY }) : null;

// ---------------------------------------------------------------------------
// Multer — 内存存储
// ---------------------------------------------------------------------------
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
    fileFilter: (_req, file, cb) => {
        const allowed = ['image/jpeg', 'image/png'];
        cb(null, allowed.includes(file.mimetype));
    }
});

// ---------------------------------------------------------------------------
// POST /api/upload-panorama — 直接上传全景图
// ---------------------------------------------------------------------------
app.post('/api/upload-panorama', upload.single('file'), async (req, res) => {
    try {
        const { name } = req.body;
        const file = req.file;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'name 为必填字段' });
        }
        if (!file) {
            return res.status(400).json({ error: '请选择要上传的图片文件（jpg/png）' });
        }

        const ext = file.mimetype === 'image/png' ? 'png' : 'jpg';
        const filename = `${uuidv4()}.${ext}`;

        // 上传到 Supabase Storage
        const { error: uploadError } = await supabase.storage
            .from('panoramas')
            .upload(filename, file.buffer, {
                contentType: file.mimetype,
                cacheControl: '3600',
                upsert: false,
            });

        if (uploadError) {
            return res.status(500).json({ error: '上传图片到 Storage 失败', detail: uploadError.message });
        }

        // 获取公开 URL
        const { data: publicUrlData } = supabase.storage
            .from('panoramas')
            .getPublicUrl(filename);

        const panoramaUrl = publicUrlData?.publicUrl;
        if (!panoramaUrl) {
            return res.status(500).json({ error: '获取公开 URL 失败' });
        }

        // 写入 projects 表
        const { data: project, error: insertError } = await supabase
            .from('projects')
            .insert({
                name: name.trim(),
                description: req.body.description || null,
                panorama_url: panoramaUrl,
                status: 'done',
            })
            .select()
            .single();

        if (insertError) {
            return res.status(500).json({ error: '写入 projects 表失败', detail: insertError.message });
        }

        // 同时创建默认房间（可指定房间名，否则用项目名）
        const roomName = req.body.room_name || name.trim();
        await supabase.from('rooms').insert({
            project_id: project.id,
            name: roomName.trim(),
            description: req.body.description || null,
            panorama_url: panoramaUrl,
            sort_order: 0,
        });

        return res.json(project);
    } catch (err) {
        console.error('[upload-panorama]', err);
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(400).json({ error: '文件大小超过 10MB 限制' });
        }
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// POST /api/generate-panorama
// Body: { name, description }
// ---------------------------------------------------------------------------
app.post('/api/generate-panorama', async (req, res) => {
    try {
        const { name, description } = req.body;

        if (!hasOpenAI) {
            return res.status(400).json({ error: '未配置 OpenAI API Key，无法生成全景图。请使用上传功能。' });
        }

        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'name 为必填字段' });
        }

        // 1) Generate image via OpenAI
        const prompt = `${description || ''}，等距柱状投影全景图，360度视角，高质量照片级渲染`;
        const imageResponse = await openai.images.generate({
            model: 'dall-e-3',
            prompt,
            n: 1,
            size: '1792x1024',
            response_format: 'url',
        });

        const imageUrl = imageResponse.data[0]?.url;
        if (!imageUrl) {
            return res.status(500).json({ error: 'OpenAI 未返回图片 URL' });
        }

        // 2) Download image as buffer
        const downloadRes = await fetch(imageUrl);
        if (!downloadRes.ok) {
            return res.status(500).json({ error: '下载生成的图片失败' });
        }
        const imageBuffer = Buffer.from(await downloadRes.arrayBuffer());

        // 3) Upload to Supabase Storage
        const filename = `${uuidv4()}.png`;
        const { data: uploadData, error: uploadError } = await supabase.storage
            .from('panoramas')
            .upload(filename, imageBuffer, {
                contentType: 'image/png',
                cacheControl: '3600',
                upsert: false,
            });

        if (uploadError) {
            return res.status(500).json({ error: '上传图片到 Storage 失败', detail: uploadError.message });
        }

        // 4) Get public URL
        const { data: publicUrlData } = supabase.storage
            .from('panoramas')
            .getPublicUrl(filename);

        const panoramaUrl = publicUrlData?.publicUrl;
        if (!panoramaUrl) {
            return res.status(500).json({ error: '获取公开 URL 失败' });
        }

        // 5) Insert into projects
        const { data: project, error: insertError } = await supabase
            .from('projects')
            .insert({
                name: name.trim(),
                description: description || null,
                panorama_url: panoramaUrl,
                status: 'done',
            })
            .select()
            .single();

        if (insertError) {
            return res.status(500).json({ error: '写入 projects 表失败', detail: insertError.message });
        }

        // 同时创建默认房间
        const generateRoomName = req.body.room_name || name.trim();
        await supabase.from('rooms').insert({
            project_id: project.id,
            name: generateRoomName.trim(),
            description: description || null,
            panorama_url: panoramaUrl,
            sort_order: 0,
        });

        return res.json(project);
    } catch (err) {
        console.error('[generate-panorama]', err);
        // OpenAI 认证错误
        if (err.status === 401) {
            return res.status(500).json({ error: 'OpenAI API Key 无效，请检查 .env 中的 OPENAI_API_KEY' });
        }
        // OpenAI 内容安全策略
        if (err.status === 400 && err.code === 'content_policy_violation') {
            return res.status(400).json({ error: '内容被 OpenAI 安全策略拒绝，请修改描述后重试' });
        }
        // OpenAI 余额不足
        if (err.status === 429) {
            return res.status(500).json({ error: 'OpenAI 配额不足或请求过于频繁，请稍后重试' });
        }
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// GET /api/stats — 项目统计（总数 / 本月新增）
// ---------------------------------------------------------------------------
app.get('/api/stats', async (_req, res) => {
    try {
        const now = new Date();
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();

        const { count: total, error: totalError } = await supabase
            .from('projects')
            .select('*', { count: 'exact', head: true });

        if (totalError) {
            return res.status(500).json({ error: '查询项目总数失败', detail: totalError.message });
        }

        const { count: newThisMonth, error: monthError } = await supabase
            .from('projects')
            .select('*', { count: 'exact', head: true })
            .gte('created_at', startOfMonth);

        if (monthError) {
            return res.status(500).json({ error: '查询本月新增失败', detail: monthError.message });
        }

        // 状态分布
        const { count: doneCount } = await supabase
            .from('projects').select('*', { count: 'exact', head: true }).eq('status', 'done');
        const { count: generatingCount } = await supabase
            .from('projects').select('*', { count: 'exact', head: true }).eq('status', 'generating');

        return res.json({
            total_projects: total || 0,
            new_this_month: newThisMonth || 0,
            status_distribution: {
                done: doneCount || 0,
                generating: generatingCount || 0,
            },
        });
    } catch (err) {
        console.error('[get-stats]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// GET /api/stats/trend — 最近7天每日项目创建数量
// ---------------------------------------------------------------------------
app.get('/api/stats/trend', async (_req, res) => {
    try {
        const days = [];
        const now = new Date();
        for (let i = 6; i >= 0; i--) {
            const d = new Date(now);
            d.setDate(d.getDate() - i);
            days.push({
                date: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
                start: new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString(),
                end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).toISOString(),
                count: 0,
            });
        }

        const { data, error } = await supabase
            .from('projects')
            .select('created_at')
            .gte('created_at', days[0].start);

        if (error) {
            return res.status(500).json({ error: '查询趋势数据失败', detail: error.message });
        }

        for (const row of data || []) {
            const d = new Date(row.created_at);
            const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            const day = days.find(x => x.date === key);
            if (day) day.count++;
        }

        return res.json(days.map(d => ({ date: d.date, count: d.count })));
    } catch (err) {
        console.error('[get-trend]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// GET /api/projects — 按 created_at 降序返回所有项目
// ---------------------------------------------------------------------------
app.get('/api/projects', async (_req, res) => {
    try {
        const { data, error } = await supabase
            .from('projects')
            .select('*')
            .order('created_at', { ascending: false });

        if (error) {
            return res.status(500).json({ error: '查询项目列表失败', detail: error.message });
        }

        return res.json(data);
    } catch (err) {
        console.error('[get-projects]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// GET /api/projects/:id — 根据 id 查询单个项目
// ---------------------------------------------------------------------------
app.get('/api/projects/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const { data, error } = await supabase
            .from('projects')
            .select('*')
            .eq('id', id)
            .single();

        if (error) {
            if (error.code === 'PGRST116') {
                return res.status(404).json({ error: '项目不存在' });
            }
            return res.status(500).json({ error: '查询项目失败', detail: error.message });
        }

        return res.json(data);
    } catch (err) {
        console.error('[get-project]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// DELETE /api/projects/:id — 删除指定项目
// ---------------------------------------------------------------------------
app.delete('/api/projects/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const { data: project, error: fetchError } = await supabase
            .from('projects')
            .select('panorama_url')
            .eq('id', id)
            .single();

        if (fetchError) {
            if (fetchError.code === 'PGRST116') {
                return res.status(404).json({ error: '项目不存在' });
            }
            return res.status(500).json({ error: '查询项目失败', detail: fetchError.message });
        }

        const { data: deletedRows, error: deleteError } = await supabase
            .from('projects')
            .delete()
            .eq('id', id)
            .select();

        if (deleteError) {
            return res.status(500).json({ error: '删除项目失败', detail: deleteError.message });
        }

        if (!deletedRows || deletedRows.length === 0) {
            return res.status(500).json({ error: '删除失败：无权限或项目已被删除。请确认 Supabase 已配置 DELETE 行级安全策略（见 sql/init.sql）' });
        }

        return res.json({ success: true, id });
    } catch (err) {
        console.error('[delete-project]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// GET /api/projects/:id/rooms — 获取项目下所有房间
// ---------------------------------------------------------------------------
app.get('/api/projects/:id/rooms', async (req, res) => {
    try {
        const { id } = req.params;
        const { data, error } = await supabase
            .from('rooms')
            .select('*')
            .eq('project_id', id)
            .order('sort_order', { ascending: true });

        if (error) {
            return res.status(500).json({ error: '查询房间列表失败', detail: error.message });
        }
        return res.json(data || []);
    } catch (err) {
        console.error('[get-rooms]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// POST /api/projects/:id/rooms — 为项目添加房间（上传全景图）
// ---------------------------------------------------------------------------
app.post('/api/projects/:id/rooms', upload.single('file'), async (req, res) => {
    try {
        const { id: projectId } = req.params;
        const { name, description, sort_order } = req.body;

        if (!name || !name.trim()) {
            return res.status(400).json({ error: 'name 为必填字段' });
        }
        if (!req.file) {
            return res.status(400).json({ error: '请选择要上传的全景图片（jpg/png）' });
        }

        // 验证项目存在
        const { data: project, error: projectError } = await supabase
            .from('projects')
            .select('id')
            .eq('id', projectId)
            .single();

        if (projectError) {
            return res.status(404).json({ error: '项目不存在' });
        }

        const ext = req.file.mimetype === 'image/png' ? 'png' : 'jpg';
        const filename = `${uuidv4()}.${ext}`;

        const { error: uploadError } = await supabase.storage
            .from('panoramas')
            .upload(filename, req.file.buffer, {
                contentType: req.file.mimetype,
                cacheControl: '3600',
                upsert: false,
            });

        if (uploadError) {
            return res.status(500).json({ error: '上传图片失败', detail: uploadError.message });
        }

        const { data: publicUrlData } = supabase.storage
            .from('panoramas')
            .getPublicUrl(filename);

        const panoramaUrl = publicUrlData?.publicUrl;

        const { data: room, error: insertError } = await supabase
            .from('rooms')
            .insert({
                project_id: projectId,
                name: name.trim(),
                description: description || null,
                panorama_url: panoramaUrl,
                sort_order: parseInt(sort_order) || 0,
            })
            .select()
            .single();

        if (insertError) {
            return res.status(500).json({ error: '创建房间失败', detail: insertError.message });
        }

        return res.json(room);
    } catch (err) {
        console.error('[add-room]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// DELETE /api/rooms/:id — 删除单个房间
// ---------------------------------------------------------------------------
app.delete('/api/rooms/:id', async (req, res) => {
    try {
        const { id } = req.params;

        const { data: room, error: fetchError } = await supabase
            .from('rooms')
            .select('panorama_url')
            .eq('id', id)
            .single();

        if (fetchError) {
            return res.status(404).json({ error: '房间不存在' });
        }

        // 尝试删除 Storage 中的文件
        if (room.panorama_url) {
            try {
                const urlObj = new URL(room.panorama_url);
                const pathParts = urlObj.pathname.split('/');
                const storagePath = pathParts[pathParts.length - 1];
                await supabase.storage.from('panoramas').remove([storagePath]);
            } catch (_) { /* 文件可能已删除，忽略 */ }
        }

        const { data: deletedRows, error: deleteError } = await supabase
            .from('rooms')
            .delete()
            .eq('id', id)
            .select();

        if (deleteError) {
            return res.status(500).json({ error: '删除房间失败', detail: deleteError.message });
        }

        if (!deletedRows || deletedRows.length === 0) {
            return res.status(500).json({ error: '删除失败：无权限' });
        }

        return res.json({ success: true, id });
    } catch (err) {
        console.error('[delete-room]', err);
        return res.status(500).json({ error: '服务器内部错误', detail: err.message });
    }
});

// ---------------------------------------------------------------------------
// GET /api/config — 返回客户端需要的配置（如本机局域网地址）
// ---------------------------------------------------------------------------
app.get('/api/config', (_req, res) => {
    res.json({ baseUrl: BASE_URL });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at:`);
    console.log(`  Local:   http://localhost:${PORT}`);
    console.log(`  Network: http://${LOCAL_IP}:${PORT}`);
});
