document.getElementById('request-btn').addEventListener('click', async () => {
  const errorMsg = document.getElementById('error-msg');
  const successMsg = document.getElementById('success-msg');
  const btn = document.getElementById('request-btn');
  const desc = document.getElementById('description');

  try {
    errorMsg.style.display = 'none';
    
    await navigator.mediaDevices.getUserMedia({ audio: true });
    
    // Permission granted
    btn.style.display = 'none';
    desc.style.display = 'none';
    successMsg.style.display = 'block';
    
    // Optional: Close tab after a delay
    setTimeout(() => {
     // window.close(); // Often blocked by browser if not opened by script, but worth a try
    }, 2000);
    
  } catch (error) {
    console.error(error);
    errorMsg.textContent = `Error: ${error.message}. Please ensure you have not blocked this extension in browser settings.`;
    errorMsg.style.display = 'block';
  }
});
