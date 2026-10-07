import { headersFromRelayBody } from './relayHeaders';

describe('headersFromRelayBody', () => {
  it('reads a headers map and explicit list fields', () => {
    const headers = headersFromRelayBody({
      headers: {
        'List-Unsubscribe': '<https://example.com/u/1>, <mailto:u@example.com>',
        'List-ID': ' <news.example.com> ',
        Received: 'from evil',
      },
      list_unsubscribe_post: 'List-Unsubscribe=One-Click',
    });

    expect(headers).toEqual([
      { key: 'List-Unsubscribe', value: '<https://example.com/u/1>, <mailto:u@example.com>' },
      { key: 'List-ID', value: '<news.example.com>' },
      { key: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
    ]);
  });

  it('lets explicit fields override the map and strips newlines', () => {
    const headers = headersFromRelayBody({
      headers: [{ key: 'List-Unsubscribe', value: '<https://old.example/u>' }],
      list_unsubscribe: '<https://new.example/u>\r\nBcc: leak@evil.test',
    });

    expect(headers).toEqual([{ key: 'List-Unsubscribe', value: '<https://new.example/u> Bcc: leak@evil.test' }]);
  });
});
