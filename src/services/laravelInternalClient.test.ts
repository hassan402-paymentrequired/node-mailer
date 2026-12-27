import { postSupportReply } from './laravelInternalClient';

const image = { filename: 'big.png', contentType: 'image/png', size: 3, content: Buffer.from('abc') };
const reply = { address: 'a', from: 'b', messageId: '<1>', text: 'Hi', images: [image], skipped: [] };
const answer = (status: number, body: object = {}) => new Response(JSON.stringify(body), { status });

afterEach(() => jest.restoreAllMocks());

it('sends the words alone when the pictures are too big', async () => {
  const fetch = jest.spyOn(global, 'fetch').mockResolvedValueOnce(answer(413)).mockResolvedValueOnce(answer(201));

  await expect(postSupportReply(reply)).resolves.toEqual({ status: 'added' });
  const second = fetch.mock.calls[1][1]?.body as FormData;
  expect(second.getAll('images[]')).toEqual([]);
  expect(second.getAll('skipped[]')).toEqual(['big.png']);
});

it('says whether trying again can help', async () => {
  const fetch = jest.spyOn(global, 'fetch');
  fetch.mockResolvedValueOnce(answer(413));
  await expect(postSupportReply({ ...reply, images: [] })).resolves.toMatchObject({ status: 'refused' });
  fetch.mockResolvedValueOnce(answer(422, { message: 'No' }));
  await expect(postSupportReply(reply)).resolves.toEqual({ status: 'refused', message: 'No' });
  fetch.mockResolvedValueOnce(answer(500));
  await expect(postSupportReply(reply)).resolves.toEqual({ status: 'unavailable' });
  fetch.mockRejectedValueOnce(new Error('down'));
  await expect(postSupportReply(reply)).resolves.toEqual({ status: 'unavailable' });
});
