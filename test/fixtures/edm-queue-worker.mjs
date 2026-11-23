import events, { EdmQueueProgress as Progress } from './index.mjs';

export class EdmQueueProgress extends Progress {
  constructor(state, env) {
    const queue = env.MAIL_QUEUE;
    super(state, {
      ...env,
      MAIL_QUEUE: {
        sendBatch(messages) {
          // Inject a confirmed rejection before submitting this chunk.
          // Every accepted message still passes through the real local Queue.
          if (env.REJECT_TAIL && messages[0].body.guestId === 1100) {
            throw new Error('Queue overloaded (10250)');
          }
          return queue.sendBatch(messages);
        },
      },
    });
  }
}

const received = [];

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/__smoke/received') return Response.json(received);
    return events.fetch(request, env, ctx);
  },

  async queue(batch) {
    for (const message of batch.messages) {
      received.push(message.body.guestId);
      message.ack();
    }
  },
};
