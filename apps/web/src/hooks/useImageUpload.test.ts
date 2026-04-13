import { buildImageUploadPath } from './useImageUpload';

describe('buildImageUploadPath', () => {
  it('keeps app-builder image paths unchanged by default', () => {
    expect(buildImageUploadPath('message-uuid')).toBe('message-uuid');
  });

  it('prefixes image paths when configured', () => {
    expect(buildImageUploadPath('message-uuid', 'cloud-agent')).toBe('cloud-agent/message-uuid');
  });
});
