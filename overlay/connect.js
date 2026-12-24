fetch('/api/access').then(response => {
    if (!response.ok) throw new Error('접속 정보를 읽을 수 없습니다.');
    return response.json();
}).then(settings => {
    const root = document.getElementById('mobile-addresses');
    const mobile = settings.urls.filter(url => !/^http:\/\/127\.0\.0\.1:/.test(url));
    for (const address of mobile) {
        const section = document.createElement('section');
        const link = document.createElement('a');
        const code = document.createElement('div');
        link.href = link.textContent = address;
        code.className = 'qr';
        code.setAttribute('role', 'img');
        code.setAttribute('aria-label', address + ' 접속 QR');
        section.append(link, code);
        root.append(section);
        if (typeof QRCode !== 'undefined') new QRCode(code, { text: address, width: 156, height: 156 });
    }
    const message = document.getElementById('mobile-message');
    message.textContent = settings.warnings.length ? settings.warnings.join(' · ') : mobile.length ? '' : '서버 설정에서 LAN 접속을 켠 뒤 연결을 시작하세요.';
}).catch(error => { document.getElementById('mobile-message').textContent = error.message; });
